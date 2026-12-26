import * as NodeAssert from "node:assert/strict";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import { BaseSequencer } from "vite-plus/test/node";
import { WeightedWebShardSequencer, webTestWeightMs } from "./web-shard-sequencer.ts";
import shardWeights from "./web-shard-weights.json" with { type: "json" };

const root = NodeURL.fileURLToPath(new URL("../../../apps/web", import.meta.url));
const { fileMilliseconds } = shardWeights;
const timedPaths = Object.keys(fileMilliseconds);
const touch = /\.touch\.browser\.test\.tsx?$/;
const browser = /\.browser\.test\.tsx?$/;
const projects = [
  { name: "unit", unknown: "src/new.test.ts", matches: (file) => !browser.test(file) },
  {
    name: "browser (chromium)",
    unknown: "src/new.browser.test.tsx",
    matches: (file) => browser.test(file) && !touch.test(file),
  },
  {
    name: "browser (chromium touch)",
    unknown: "src/new.touch.browser.test.tsx",
    matches: (file) => touch.test(file),
  },
];

function specifications(paths) {
  return paths.map((file) => ({
    moduleId: NodePath.join(root, file),
    project: { name: projects.find(({ matches }) => matches(file)).name },
  }));
}

function split(Sequencer, files) {
  return Promise.all(
    [1, 2, 3, 4].map((index) =>
      new Sequencer({ config: { root, shard: { index, count: 4 } } }).shard(files),
    ),
  );
}

NodeTest.test(
  "the four web shards partition discovered specs, including new files in every project",
  async () => {
    const files = specifications([...timedPaths, ...projects.map(({ unknown }) => unknown)]);
    const shards = await split(WeightedWebShardSequencer, files);
    const found = shards.flat().map((spec) => spec.moduleId);
    NodeAssert.ok(shards.every((shard) => shard.length > 0));
    NodeAssert.equal(new Set(found).size, found.length, "shards must be disjoint");
    NodeAssert.deepEqual(found.toSorted(), files.map((spec) => spec.moduleId).toSorted());
    NodeAssert.deepEqual(await split(WeightedWebShardSequencer, files.toReversed()), shards);
  },
);

NodeTest.test("new files use the median timing of their web project", () => {
  NodeAssert.ok(
    timedPaths.every(
      (file) => Number.isSafeInteger(fileMilliseconds[file]) && fileMilliseconds[file] > 0,
    ),
  );
  for (const { unknown, matches } of projects) {
    const samples = timedPaths
      .filter(matches)
      .map((file) => fileMilliseconds[file])
      .sort((a, b) => a - b);
    const low = samples[Math.floor((samples.length - 1) / 2)];
    const high = samples[Math.floor(samples.length / 2)];
    NodeAssert.equal(webTestWeightMs(unknown), Math.round((low + high) / 2));
  }
});

NodeTest.test(
  "observed web timings give LPT a lower worst-shard load than Vitest's default",
  async (t) => {
    const files = specifications(timedPaths);
    const worst = (shards) =>
      Math.max(
        ...shards.map((shard) =>
          shard.reduce((total, { moduleId }) => {
            const file = NodePath.relative(root, moduleId).split(NodePath.sep).join("/");
            return total + fileMilliseconds[file];
          }, 0),
        ),
      );
    const before = worst(await split(BaseSequencer, files));
    const after = worst(await split(WeightedWebShardSequencer, files));
    t.diagnostic(`Worst shard's recorded work: ${before} ms → ${after} ms`);
    NodeAssert.ok(after < before);
  },
);
