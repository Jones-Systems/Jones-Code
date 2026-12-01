import { aggregateServerShardCaptures } from "./aggregate.ts";
import { parseWeightsEnvelope, serializeWeightsEnvelope, weightsDigest } from "./envelope.ts";
import { serializeFixedWeights } from "./fixed.ts";
import { SOURCE_BRANCH, WORKFLOW_PATH } from "./select.ts";

const REPOSITORY = "Jones-Systems/Jones-Code";
const REF = `refs/heads/${SOURCE_BRANCH}`;

export function generateFixedWeights(inputs: { weightsText: string; captures: string[] }[]) {
  if (inputs.length < 2) throw new Error("Supply at least two successful main attempts");
  const measured = inputs.map(({ weightsText, captures }) => {
    const { source, weights } = parseWeightsEnvelope(weightsText);
    if (
      source.repository !== REPOSITORY ||
      source.workflowRef !== `${REPOSITORY}/${WORKFLOW_PATH}@${REF}` ||
      source.ref !== REF ||
      source.event !== "push" ||
      source.runAttempt !== 1
    ) {
      throw new Error(`Run ${source.runId} must be an original main CI attempt`);
    }
    const { envelope } = aggregateServerShardCaptures(captures, { shardCount: source.shardCount });
    if (serializeWeightsEnvelope(envelope) !== weightsText) {
      throw new Error(`Run ${source.runId} weights do not reproduce from its timing captures`);
    }
    return {
      source: {
        runId: source.runId,
        runAttempt: 1 as const,
        headSha: source.headSha,
        weightsDigest: weightsDigest(weightsText),
        // Bind the exact captures independently of directory enumeration order.
        timingsDigest: weightsDigest(JSON.stringify(captures.map(weightsDigest).toSorted())),
      },
      manifest: source.manifestDigest,
      weights,
    };
  });
  const first = measured[0]!;
  if (measured.some(({ manifest }) => manifest !== first.manifest)) {
    throw new Error("All training runs must cover the same file manifest");
  }
  const weights = Object.fromEntries(
    Object.keys(first.weights).map((path) => {
      // Captures record integer milliseconds. Sum those before dividing so
      // the exact arithmetic mean is independent of summation order.
      const sumMs = measured.reduce((sum, run) => sum + Math.round(run.weights[path]! * 1000), 0);
      return [path, sumMs / (1000 * measured.length)];
    }),
  );
  return serializeFixedWeights(
    measured.map(({ source }) => source),
    weights,
  );
}
