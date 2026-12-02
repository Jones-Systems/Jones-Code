// @effect-diagnostics nodeBuiltinImport:off - vitest loads this sequencer from the config,
// outside any Effect runtime, and only needs path.relative.
import * as NodePath from "node:path";

import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

import { DISCOVERED_SERVER_SPECS } from "../../../../scripts/jones/server-shard-weights/capture.ts";
import {
  loadRuntimeWeights,
  TIMINGS_PATH_ENV,
  WEIGHTS_PATH_ENV,
  wallSecondsFor,
} from "../../../../scripts/jones/server-shard-weights/envelope.ts";
import { loadFixedWeights } from "../../../../scripts/jones/server-shard-weights/fixed.ts";

// Include import time (~1/3 of CI shards) in weights; derive identical splits so each file runs once.
export class WeightedShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    if (process.env[TIMINGS_PATH_ENV]) {
      Object.assign(this.ctx, { [DISCOVERED_SERVER_SPECS]: files.slice() });
    }
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const path = process.env[WEIGHTS_PATH_ENV];
    const { weights } = path ? loadRuntimeWeights(process.env, path) : loadFixedWeights();
    const weighted = files
      .map((spec) => {
        const key = NodePath.relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/");
        return { spec, key, seconds: wallSecondsFor(weights, key) };
      })
      .toSorted((a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    const loads = Array.from({ length: count }, () => 0);
    const picked: TestSpecification[] = [];
    for (const file of weighted) {
      const least = Math.min(...loads);
      const lightest = loads.indexOf(least);
      loads[lightest] = least + file.seconds;
      if (lightest === index - 1) picked.push(file.spec);
    }
    return picked;
  }
}
