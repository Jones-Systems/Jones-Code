import type { Plugin } from "vite-plus";

export function webShardPlugin(): Plugin {
  return {
    name: "jones:web-shard-sequencer",
    async config({ test }) {
      // Vitest merges CLI options before ordinary Vite config hooks run.
      const shard = test && "shard" in test ? test.shard : undefined;
      if (typeof shard !== "string" || !/^[1-6]\/6$/.test(shard)) return;
      const { sequencer, shuffle } = test?.sequence ?? {};
      if (sequencer || (typeof shuffle === "object" ? shuffle?.files : shuffle)) return;
      const { WeightedWebShardSequencer } = await import("./weightedWebShardSequencer.ts");
      return { test: { sequence: { sequencer: WeightedWebShardSequencer } } };
    },
  };
}
