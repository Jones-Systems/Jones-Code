import type { JonesCpuProfile } from "@t3tools/contracts/jones/rendererProfile";
import { describe, expect, it } from "vite-plus/test";

import { summarizeCpuProfile } from "./cpuProfileSummary.ts";

const node = (id: number, functionName: string, children: ReadonlyArray<number> = []) => ({
  id,
  callFrame: {
    functionName,
    scriptId: functionName.startsWith("(") ? "0" : "7",
    url: functionName.startsWith("(") ? "" : "t3code://app/assets/main.js",
    lineNumber: functionName.startsWith("(") ? -1 : 4,
    columnNumber: functionName.startsWith("(") ? -1 : functionName.length,
  },
  children,
});

/** Each sample lasts as many milliseconds as `[nodeId, ms]` says. */
function profile(
  nodes: JonesCpuProfile["nodes"],
  samples: ReadonlyArray<readonly [number, number]>,
): JonesCpuProfile {
  return {
    nodes,
    startTime: 1_000,
    endTime: 1_000 + samples.reduce((sum, [, ms]) => sum + ms * 1_000, 0),
    samples: samples.map(([id]) => id),
    timeDeltas: samples.map((_, index) => (index === 0 ? 0 : samples[index - 1]![1] * 1_000)),
  };
}

describe("CPU profile summary", () => {
  it("splits time between idle, JavaScript, the browser and garbage collection", () => {
    const summary = summarizeCpuProfile(
      profile(
        [
          node(1, "(root)", [2, 3, 4, 5]),
          node(2, "(idle)"),
          node(3, "(program)"),
          node(4, "(garbage collector)"),
          node(5, "render"),
        ],
        [
          [2, 40],
          [3, 20],
          [4, 10],
          [5, 30],
        ],
      ),
    );
    expect(summary).toMatchObject({
      sampledMs: 100,
      busyShare: 0.6,
      nativeMs: 20,
      garbageCollectorMs: 10,
      javascriptMs: 30,
    });
    expect(summary.topSelf).toEqual([
      {
        name: "render",
        url: "t3code://app/assets/main.js",
        line: 5,
        column: 7,
        selfMs: 30,
        inclusiveMs: 30,
      },
    ]);
  });

  it("counts a recursive function's inclusive time once", () => {
    const summary = summarizeCpuProfile(
      profile(
        [node(1, "(root)", [2]), node(2, "walk", [3]), node(3, "walk", [4]), node(4, "leaf")],
        [
          [2, 10],
          [3, 20],
          [4, 70],
        ],
      ),
    );
    expect(summary.topInclusive.map(({ name, inclusiveMs }) => [name, inclusiveMs])).toEqual([
      ["walk", 100],
      ["leaf", 70],
    ]);
    expect(summary.topSelf.map(({ name, selfMs }) => [name, selfMs])).toEqual([
      ["leaf", 70],
      ["walk", 30],
    ]);
  });

  it("lists separate heavy call paths, outermost caller first", () => {
    const summary = summarizeCpuProfile(
      profile(
        [
          node(1, "(root)", [2, 5]),
          node(2, "onMessage", [3, 4]),
          node(3, "decode"),
          node(4, "store"),
          node(5, "onScroll"),
        ],
        [
          [3, 60],
          [4, 10],
          [5, 25],
        ],
      ),
    );
    expect(
      summary.heaviestPaths.map(({ ms, frames }) => [
        ms,
        frames.map((frame) => frame.split(" ")[0]),
      ]),
    ).toEqual([
      [60, ["onMessage", "decode"]],
      [25, ["onScroll"]],
      [10, ["onMessage", "store"]],
    ]);
  });

  it("summarizes a recording without samples", () => {
    expect(summarizeCpuProfile(profile([node(1, "(root)")], []))).toMatchObject({
      sampledMs: 0,
      busyShare: 0,
      topSelf: [],
      heaviestPaths: [],
    });
  });
});
