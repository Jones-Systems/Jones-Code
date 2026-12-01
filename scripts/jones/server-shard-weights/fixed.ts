// @effect-diagnostics nodeBuiltinImport:off - The sparse CI selector validates the committed map with Node alone.
import * as NodeFS from "node:fs";

import {
  DIGEST_PATTERN,
  MAX_WEIGHTS_BYTES,
  RUN_ID_PATTERN,
  SHA_PATTERN,
  compareStrings,
  exactObject,
  manifestDigest,
  parseWeightMap,
  text,
  weightsDigest,
} from "./envelope.ts";

const SCHEMA = "jones.server-shard-fixed-weights/v1";
const FILE_NAME = "fixed-weights.json";
export const FIXED_WEIGHTS_PATH = `scripts/jones/server-shard-weights/${FILE_NAME}`;

interface TrainingSource {
  runId: string;
  runAttempt: 1;
  headSha: string;
  weightsDigest: string;
  timingsDigest: string;
}

function invalid(reason: string): never {
  throw new Error(`Invalid fixed server shard weights: ${reason}`);
}

function canonical(sources: TrainingSource[], weights: Record<string, number>): string {
  const paths = Object.keys(weights);
  return `${JSON.stringify(
    {
      schema: SCHEMA,
      fileCount: paths.length,
      manifestDigest: manifestDigest(paths),
      weightsDigest: weightsDigest(JSON.stringify(weights)),
      sources,
      weights,
    },
    null,
    2,
  )}\n`;
}

export function parseFixedWeights(input: string) {
  if (Buffer.byteLength(input) > MAX_WEIGHTS_BYTES) invalid("file exceeds the size limit");
  const map = exactObject(
    JSON.parse(input),
    ["schema", "fileCount", "manifestDigest", "weightsDigest", "sources", "weights"],
    "fixed map",
  );
  if (map.schema !== SCHEMA) invalid("unknown schema");
  if (!Array.isArray(map.sources) || map.sources.length < 2) invalid("need two or more sources");
  const sources: TrainingSource[] = map.sources.map((value: unknown): TrainingSource => {
    const source = exactObject(
      value,
      ["runId", "runAttempt", "headSha", "weightsDigest", "timingsDigest"],
      "fixed map source",
    );
    if (source.runAttempt !== 1) invalid("sources must be first attempts");
    return {
      runId: text(source.runId, "run ID", RUN_ID_PATTERN),
      runAttempt: 1,
      headSha: text(source.headSha, "head SHA", SHA_PATTERN),
      weightsDigest: text(source.weightsDigest, "combined weights digest", DIGEST_PATTERN),
      timingsDigest: text(source.timingsDigest, "timings digest", DIGEST_PATTERN),
    };
  });
  if (new Set(sources.map(({ runId }) => runId)).size !== sources.length) {
    invalid("duplicate training run");
  }
  const weights = parseWeightMap(map.weights);
  const orderedSources = sources.toSorted((a, b) => compareStrings(a.runId, b.runId));
  // This also rejects a bad file count, manifest or weights digest, and duplicate JSON keys.
  if (input !== canonical(orderedSources, weights)) {
    invalid("map does not match its canonical bytes");
  }
  return { weights, digest: weightsDigest(input) };
}

export function loadFixedWeights(path = new URL(FILE_NAME, import.meta.url)) {
  if (NodeFS.statSync(path).size > MAX_WEIGHTS_BYTES) invalid("file exceeds the size limit");
  const bytes = NodeFS.readFileSync(path);
  const input = bytes.toString("utf8");
  if (!Buffer.from(input).equals(bytes)) invalid("file is not UTF-8");
  return parseFixedWeights(input);
}

export function serializeFixedWeights(sources: TrainingSource[], weights: Record<string, number>) {
  const input = canonical(
    sources.toSorted((a, b) => compareStrings(a.runId, b.runId)),
    parseWeightMap(weights),
  );
  parseFixedWeights(input);
  return input;
}
