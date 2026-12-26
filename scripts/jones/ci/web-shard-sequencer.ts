// oxlint-disable effecttsgo/node-builtin-import -- Vitest config runs outside the application runtime.
import * as NodePath from "node:path";
import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";
import shardWeights from "./web-shard-weights.json" with { type: "json" };

const recordedMs: Readonly<Record<string, number>> = shardWeights.fileMilliseconds;

function projectOf(path: string) {
  if (/\.touch\.browser\.test\.tsx?$/.test(path)) return "touch";
  return /\.browser\.test\.tsx?$/.test(path) ? "chromium" : "unit";
}

function medianMs(values: readonly number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const left = sorted[Math.floor((sorted.length - 1) / 2)];
  const right = sorted[Math.floor(sorted.length / 2)];
  return left === undefined || right === undefined ? undefined : Math.round((left + right) / 2);
}

const samples: Record<ReturnType<typeof projectOf>, number[]> = {
  unit: [],
  chromium: [],
  touch: [],
};
for (const [path, milliseconds] of Object.entries(recordedMs)) {
  samples[projectOf(path)].push(milliseconds);
}
const fallbackMs = medianMs(Object.values(recordedMs)) ?? 1;
const projectMedianMs = {
  unit: medianMs(samples.unit),
  chromium: medianMs(samples.chromium),
  touch: medianMs(samples.touch),
};

export function webTestWeightMs(path: string) {
  return recordedMs[path] ?? projectMedianMs[projectOf(path)] ?? fallbackMs;
}

export class WeightedWebShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;

    // Vitest supplies the full discovered set. Every shard calculates the same
    // assignment, with ties broken by path, project and then shard number.
    const weighted = files
      .map((spec) => {
        const path = NodePath.relative(root, spec.moduleId).split(NodePath.sep).join("/");
        return { spec, key: path + "\0" + spec.project.name, ms: webTestWeightMs(path) };
      })
      .sort((a, b) => b.ms - a.ms || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    const loads = Array.from({ length: shard.count }, () => 0);
    const selected: TestSpecification[] = [];
    for (const file of weighted) {
      const least = Math.min(...loads);
      const lightest = loads.indexOf(least);
      loads[lightest] = least + file.ms;
      if (lightest === shard.index - 1) selected.push(file.spec);
    }
    return selected;
  }
}
