import type { Plugin } from "vite-plus";

export function webShardPlugin(): Plugin {
  return {
    name: "jones:web-shard-sequencer",
    async config({ test }) {
      // Vitest merges CLI options before ordinary Vite config hooks run.
      if (!/^[1-6]\/6$/.test(test?.shard ?? "") || test?.sequence?.sequencer) return;
      const shuffle = test?.sequence?.shuffle;
      if (typeof shuffle === "object" ? shuffle?.files : shuffle) return;
      const { WeightedWebShardSequencer } = await import("./weightedWebShardSequencer.ts");
      return { test: { sequence: { sequencer: WeightedWebShardSequencer } } };
    },
  };
}
