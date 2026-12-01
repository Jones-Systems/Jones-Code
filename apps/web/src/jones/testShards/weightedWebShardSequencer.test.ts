import { expect, it } from "vite-plus/test";
import type { TestSpecification, Vitest } from "vite-plus/test/node";

import shardWeights from "../../../test/jones/webShardWeights.json" with { type: "json" };
import { WeightedWebShardSequencer } from "../../../test/jones/weightedWebShardSequencer.ts";

const isBrowser = (path: string) => /\.browser\.test\.tsx?$/.test(path);

async function partition(
  paths: string[],
  root = "/checkout/apps/web",
  separator = "/",
): Promise<string[][]> {
  const count = 6;
  return Promise.all(
    Array.from({ length: count }, async (_, i) => {
      const ctx = { config: { root, shard: { index: i + 1, count } } } as unknown as Vitest;
      const specs = paths.map(
        (path) =>
          ({
            moduleId: `${root}${separator}${path.replaceAll("/", separator)}`,
            pool: isBrowser(path) ? "browser" : "forks",
          }) as TestSpecification,
      );
      const picked = await new WeightedWebShardSequencer(ctx).shard(specs);
      return picked.map((spec) => spec.moduleId.slice(root.length + 1).replaceAll("\\", "/"));
    }),
  );
}

it("partitions the discovered Web manifest once across six independent shards", async () => {
  const entries = Object.entries(shardWeights.seconds);
  const discovered = entries.slice(1).map(([path]) => path);
  discovered.push("src/new-unit.test.ts", "src/new-browser.browser.test.tsx");

  const shards = await partition(discovered);
  expect(shards.flat().sort()).toEqual([...discovered].sort());
  expect(
    await partition(discovered.toReversed(), "C:\\different\\checkout\\apps\\web", "\\"),
  ).toEqual(shards);

  for (const project of ["browser", "unit"] as const) {
    const belongsToProject = (path: string) => isBrowser(path) === (project === "browser");
    const projectPaths = discovered.filter(belongsToProject);
    expect(await partition(projectPaths)).toEqual(
      shards.map((shard) => shard.filter(belongsToProject)),
    );

    const median = shardWeights.medianSeconds[project];
    const timings = entries
      .filter(([path]) => belongsToProject(path))
      .sort(([, a], [, b]) => a - b);
    const fast = timings.findLast(([, seconds]) => seconds < median);
    const slow = timings.find(([, seconds]) => seconds > median);
    if (!fast || !slow) throw new Error(`Expected ${project} timings on both sides of its median`);
    const suffix = project === "browser" ? ".browser.test.tsx" : ".test.ts";
    const newPath = (index: number) => `src/shard-fallback-${index}${suffix}`;

    const fixture = [fast[0], slow[0], ...Array.from({ length: 6 }, (_, i) => newPath(i))];
    expect(await partition(fixture)).toEqual([
      [slow[0]],
      [newPath(0), newPath(5)],
      [newPath(1), fast[0]],
      [newPath(2)],
      [newPath(3)],
      [newPath(4)],
    ]);
  }
});
