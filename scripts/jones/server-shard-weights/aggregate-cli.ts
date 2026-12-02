// @effect-diagnostics nodeBuiltinImport:off - The one-shot CI aggregate step reads downloaded captures and writes step outputs before any Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  TimingRejection,
  aggregateServerShardCaptures,
  parseCapture,
  type ShardOverhead,
} from "./aggregate.ts";
import {
  MAX_WEIGHTS_BYTES,
  parseWeightsEnvelope,
  parseWeightsInput,
  serializeWeightsEnvelope,
  weightsDigest,
  type WeightsSource,
} from "./envelope.ts";
import { loadFixedWeights } from "./fixed.ts";
import { generateFixedWeights } from "./generate.ts";
import { WEIGHTS_FILE_NAME } from "./select.ts";

/** One shard's capture file, inside its `server-timings-a<attempt>-s<i>-of-<n>` artifact. */
export const CAPTURE_FILE_NAME = "server-timings.ndjson";
const MAX_CAPTURE_BYTES = 16_000_000;

export function captureArtifactName(
  attempt: number,
  shardIndex: number,
  shardCount: number,
): string {
  return `server-timings-a${attempt}-s${shardIndex}-of-${shardCount}`;
}

export interface AggregateInputs {
  /** `needs.test_server.result`. */
  testResult: string;
  shardCount: number;
  runAttempt: number;
  runId: string;
  repository: string;
  sha: string;
  /** What the picker chose for this run; every shard must have used exactly it. */
  selection: { mode: string; digest: string; sourceRunId: string };
  /** Shard index to capture text, for this attempt's artifacts that exist. */
  captures: ReadonlyMap<number, string>;
  /** Cache receipts for this attempt identify shards that did not measure fresh Vitest timings. */
  cacheReceipts?: ReadonlyMap<number, string>;
}

export type AggregateOutcome =
  | { status: "ineligible"; exitCode: 0; reason: string }
  | { status: "rejected"; exitCode: 1; reason: string }
  | {
      status: "published";
      exitCode: 0;
      reason: string;
      text: string;
      digest: string;
      overhead: ShardOverhead[];
    };

type CaptureSource = Pick<
  WeightsSource,
  "runId" | "runAttempt" | "repository" | "headSha" | "weightsInput"
>;

/**
 * Decides whether this run's captures can supply weights. A run whose
 * server tests did not all pass, or a rerun attempt that repeated only some
 * shards, is simply not a measurement. Passing shards whose captures fail the
 * strict checks are a CI defect and fail the job.
 */
export function decideAggregate(inputs: AggregateInputs): AggregateOutcome {
  if (inputs.testResult !== "success") {
    return {
      status: "ineligible",
      exitCode: 0,
      reason: `server tests ended ${inputs.testResult || "unknown"}`,
    };
  }
  const rejected = (reason: string) => ({ status: "rejected", exitCode: 1, reason }) as const;
  const { mode, digest, sourceRunId } = inputs.selection;
  let expectedInput: ReturnType<typeof parseWeightsInput>;
  try {
    expectedInput = parseWeightsInput(
      mode === "runtime" ? { mode, sourceRunId, digest } : digest ? { mode, digest } : { mode },
    );
  } catch (error) {
    return rejected(error instanceof Error ? error.message : String(error));
  }
  const sourceMismatch = (source: CaptureSource) =>
    [
      source.runId === inputs.runId ? undefined : "run ID",
      source.runAttempt === inputs.runAttempt ? undefined : "attempt",
      source.repository === inputs.repository ? undefined : "repository",
      source.headSha === inputs.sha ? undefined : "head SHA",
      JSON.stringify(source.weightsInput) === JSON.stringify(expectedInput)
        ? undefined
        : "weights input",
    ].filter((field) => field !== undefined);
  const wrongSource = (fields: string[]) =>
    rejected(`source-mismatch: captures record a different ${fields.join(", ")}`);
  const cacheReceipts = inputs.cacheReceipts ?? new Map<number, string>();
  for (const [shard, bytes] of cacheReceipts) {
    if (inputs.captures.has(shard)) return rejected(`conflicting evidence for shard ${shard}`);
    try {
      const receipt = JSON.parse(bytes);
      if (
        receipt.schema !== "jones.server-result-cache/v1" ||
        receipt.commit !== inputs.sha ||
        receipt.run !== inputs.runId ||
        receipt.attempt !== String(inputs.runAttempt) ||
        receipt.shard !== `${shard}/${inputs.shardCount}` ||
        receipt.weightsDigest !== (digest || null)
      )
        return rejected(`invalid cache receipt for shard ${shard}`);
    } catch {
      return rejected(`unreadable cache receipt for shard ${shard}`);
    }
  }
  const shards = inputs.captures.size + cacheReceipts.size;
  // Even when the run produces no new weights, fresh shards must agree with
  // the selector. Cache receipts and partial reruns cannot hide a different map.
  if (shards < inputs.shardCount || cacheReceipts.size > 0) {
    for (const [shard, text] of inputs.captures) {
      try {
        const [header] = parseCapture(text);
        if (header?.type !== "header") return rejected(`missing header for shard ${shard}`);
        const mismatch = sourceMismatch({ ...header, headSha: header.githubSha });
        if (header.shardIndex !== shard || header.shardCount !== inputs.shardCount) {
          mismatch.push("shard identity");
        }
        if (mismatch.length > 0) return wrongSource(mismatch);
      } catch (error) {
        if (error instanceof TimingRejection) return rejected(error.message);
        throw error;
      }
    }
  }
  if (shards < inputs.shardCount && inputs.runAttempt > 1) {
    return {
      status: "ineligible",
      exitCode: 0,
      reason: `attempt ${inputs.runAttempt} reran ${shards} of ${inputs.shardCount} shards`,
    };
  }
  if (shards < inputs.shardCount) {
    return rejected(`missing-shard: ${shards} of ${inputs.shardCount} shards uploaded captures`);
  }
  if (cacheReceipts.size > 0) {
    return {
      status: "ineligible",
      exitCode: 0,
      reason: `${cacheReceipts.size} shards used per-file test tasks; no full-shard timing measurement`,
    };
  }
  let result: ReturnType<typeof aggregateServerShardCaptures>;
  try {
    result = aggregateServerShardCaptures(
      [...inputs.captures.entries()].toSorted(([a], [b]) => a - b).map(([, text]) => text),
      { shardCount: inputs.shardCount },
    );
  } catch (error) {
    if (error instanceof TimingRejection) return rejected(error.message);
    throw error;
  }
  const { source } = result.envelope;
  const mismatch = sourceMismatch(source);
  if (mismatch.length > 0) return wrongSource(mismatch);
  const text = serializeWeightsEnvelope(result.envelope);
  return {
    status: "published",
    exitCode: 0,
    reason: `${source.fileCount} files over ${source.shardCount} shards`,
    text,
    digest: weightsDigest(text),
    overhead: result.overhead,
  };
}

/** Reads this attempt's captures as download-artifact extracts them: one directory per artifact. */
export function readCaptures(
  directory: string,
  { attempt, shardCount }: { attempt: number; shardCount: number },
  fileName = CAPTURE_FILE_NAME,
): Map<number, string> {
  const captures = new Map<number, string>();
  for (let shard = 1; shard <= shardCount; shard++) {
    const path = NodePath.join(
      directory,
      captureArtifactName(attempt, shard, shardCount),
      fileName,
    );
    if (!NodeFS.existsSync(path)) continue;
    if (NodeFS.statSync(path).size > MAX_CAPTURE_BYTES) {
      throw new TimingRejection("malformed", `shard ${shard} capture exceeds the size limit`);
    }
    captures.set(shard, NodeFS.readFileSync(path, "utf8"));
  }
  return captures;
}

const seconds = (ms: number) => (ms / 1000).toFixed(1);

export function formatSummary(outcome: AggregateOutcome): string {
  const lines = [
    "### Server shard timings",
    "",
    `- Result: \`${outcome.status}\` (${outcome.reason})`,
  ];
  if (outcome.status === "published") {
    lines.push(
      `- Digest: \`${outcome.digest}\``,
      "",
      "| Shard | Files | Startup (s) | Final tail (s) | Elapsed (s) |",
      "| ---: | ---: | ---: | ---: | ---: |",
      ...outcome.overhead.map((shard) => {
        const cells = [
          shard.shardIndex,
          shard.files,
          seconds(shard.startupMs),
          seconds(shard.finalTailMs),
          seconds(shard.elapsedMs),
        ];
        return `| ${cells.join(" | ")} |`;
      }),
    );
  }
  return `${lines.join("\n")}\n`;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function main(): number {
  if (process.argv[2] === "--generate-fixed") {
    const inputs = process.argv.slice(3).map((directory) => {
      const path = NodePath.join(directory, "server-shard-weights-a1", WEIGHTS_FILE_NAME);
      if (NodeFS.statSync(path).size > MAX_WEIGHTS_BYTES) {
        throw new Error(`Training weights in ${directory} exceed the size limit`);
      }
      const weightsText = NodeFS.readFileSync(path, "utf8");
      const { source } = parseWeightsEnvelope(weightsText);
      const captures = readCaptures(directory, { attempt: 1, shardCount: source.shardCount });
      return { weightsText, captures: [...captures.values()] };
    });
    process.stdout.write(generateFixedWeights(inputs));
    return 0;
  }
  const testResult = process.env.TEST_SERVER_RESULT ?? "";
  const shardCount = Number(process.env.SHARD_COUNT);
  const runAttempt = Number(required("GITHUB_RUN_ATTEMPT"));
  if (testResult === "success" && !(Number.isSafeInteger(shardCount) && shardCount > 0)) {
    throw new Error("SHARD_COUNT is not a shard count");
  }
  let outcome: AggregateOutcome;
  try {
    const directory = testResult === "success" ? required("CAPTURES_DIR") : null;
    const attempt = { attempt: runAttempt, shardCount };
    const mode = process.env.WEIGHTS_MODE ?? "";
    const digest = process.env.WEIGHTS_DIGEST ?? "";
    const sourceRunId = process.env.WEIGHTS_SOURCE_RUN_ID ?? "";
    if (
      directory &&
      mode === "checked-in" &&
      (sourceRunId || digest !== loadFixedWeights().digest)
    ) {
      throw new TimingRejection(
        "source-mismatch",
        "the selected digest does not match the fixed map at this checkout",
      );
    }
    outcome = decideAggregate({
      testResult,
      shardCount,
      runAttempt,
      runId: required("GITHUB_RUN_ID"),
      repository: required("GITHUB_REPOSITORY"),
      sha: required("GITHUB_SHA"),
      selection: { mode, digest, sourceRunId },
      // Only read captures when the tests passed; a failed run is not measured.
      captures: directory ? readCaptures(directory, attempt) : new Map(),
      cacheReceipts: directory
        ? readCaptures(directory, attempt, "server-result-cache.json")
        : new Map(),
    });
  } catch (error) {
    if (!(error instanceof TimingRejection)) throw error;
    outcome = { status: "rejected", exitCode: 1, reason: error.message };
  }
  if (outcome.status === "published") NodeFS.writeFileSync(required("WEIGHTS_OUT"), outcome.text);
  const digest = outcome.status === "published" ? outcome.digest : "";
  NodeFS.appendFileSync(
    required("GITHUB_OUTPUT"),
    `eligible=${outcome.status === "published"}\ndigest=${digest}\n`,
  );
  const summary = formatSummary(outcome);
  if (process.env.GITHUB_STEP_SUMMARY) {
    NodeFS.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
  (outcome.exitCode === 0 ? process.stdout : process.stderr).write(summary);
  return outcome.exitCode;
}

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(
      `Server shard timing aggregation failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
