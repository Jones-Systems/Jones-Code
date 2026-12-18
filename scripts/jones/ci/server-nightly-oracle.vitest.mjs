import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import serverConfig from "../../../apps/server/vite.config.ts";
import { WeightedShardSequencer } from "../../../apps/server/src/testUtils/weightedShardSequencer.ts";

class OracleSequencer extends WeightedShardSequencer {
  async sort(files) {
    // Vitest 5.1.2 keeps the configured sequencer even with
    // --sequence.shuffle.files. Keep weighted shard membership and shuffle
    // only the order within a shard using the logged Vitest seed.
    const { root, sequence } = this.ctx.config;
    return files
      .map((file) => ({
        file,
        rank: NodeCrypto.createHash("sha256")
          .update(JSON.stringify([sequence.seed, NodePath.relative(root, file.moduleId)]))
          .digest("hex"),
      }))
      .toSorted((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0))
      .map(({ file }) => file);
  }
}

export default {
  ...serverConfig,
  test: {
    ...serverConfig.test,
    isolate: true,
    fileParallelism: false,
    cache: false,
    fsModuleCache: false,
    sequence: { ...serverConfig.test.sequence, sequencer: OracleSequencer },
  },
};
