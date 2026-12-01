// @effect-diagnostics nodeBuiltinImport:off - Vitest resolves its discovered file paths outside the Effect runtime.
import * as NodePath from "node:path";

import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

import shardWeights from "./webShardWeights.json" with { type: "json" };

const recordedSeconds: Readonly<Record<string, number>> = shardWeights.seconds;

export class WeightedWebShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    const { index, count } = shard;
    const { relative } = /^[a-z]:[\\/]|^\\\\|^\/\//i.test(root) ? NodePath.win32 : NodePath.posix;
    const loads = {
      browser: Array.from({ length: count }, () => 0),
      unit: Array.from({ length: count }, () => 0),
    };
    const weighted = files.map((spec) => {
      const key = relative(root, spec.moduleId).replaceAll("\\", "/");
      const project = spec.pool === "browser" ? "browser" : "unit";
      return {
        spec,
        key,
        project,
        seconds: recordedSeconds[key] ?? shardWeights.medianSeconds[project],
      };
    });
    weighted.sort((a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    const picked: TestSpecification[] = [];
    for (const { spec, project, seconds } of weighted) {
      // Each project keeps its own load. Equal loads go to the lowest shard number.
      const projectLoads = loads[project];
      const least = Math.min(...projectLoads);
      const lightest = projectLoads.indexOf(least);
      projectLoads[lightest] = least + seconds;
      if (lightest === index - 1) picked.push(spec);
    }
    return picked;
  }
}
