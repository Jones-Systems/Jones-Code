import type { JonesCpuProfile } from "@t3tools/contracts/jones/rendererProfile";

const TOP_SELF = 20;
/** Longer, because framework callers sit above every app function here. */
const TOP_INCLUSIVE = 40;
const HEAVIEST_PATHS = 5;
/** A path continues into a callee only while that callee holds most of the caller's time. */
const DOMINANT_SHARE = 0.5;
const PATH_FRAMES = 14;

/** V8's names for time outside JavaScript functions. */
const ROOT = "(root)";
const IDLE = "(idle)";
const NATIVE = "(program)";
const GARBAGE_COLLECTOR = "(garbage collector)";

interface ProfiledFunction {
  readonly name: string;
  /** Empty for a function built into the browser. */
  readonly url: string;
  /** 1-based, as editors and Developer Tools show them. */
  readonly line: number;
  readonly column: number;
  readonly selfMs: number;
  readonly inclusiveMs: number;
}

export interface CpuProfileSummary {
  readonly sampledMs: number;
  /** Share of the sampled time that the main thread was not idle, from 0 to 1. */
  readonly busyShare: number;
  readonly javascriptMs: number;
  readonly garbageCollectorMs: number;
  /** Browser work outside JavaScript, such as style, layout and painting. */
  readonly nativeMs: number;
  readonly topSelf: ReadonlyArray<ProfiledFunction>;
  readonly topInclusive: ReadonlyArray<ProfiledFunction>;
  /** Separate parts of the call tree, outermost caller first. */
  readonly heaviestPaths: ReadonlyArray<{
    readonly ms: number;
    readonly frames: ReadonlyArray<string>;
  }>;
}

type ProfileNode = JonesCpuProfile["nodes"][number];
type Frame = ProfileNode["callFrame"];

const isPseudo = (frame: Frame) => frame.url === "" && /^\(.+\)$/.test(frame.functionName);
const nameOf = (frame: Frame) => frame.functionName || "(anonymous)";
const round = (ms: number) => Math.round(ms * 10) / 10;

const describe = (frame: Frame) => {
  const file = frame.url.split("/").pop();
  return file
    ? `${nameOf(frame)} (${file}:${frame.lineNumber + 1}:${frame.columnNumber + 1})`
    : nameOf(frame);
};

export function summarizeCpuProfile(profile: JonesCpuProfile): CpuProfileSummary {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const selfMs = new Map<number, number>();
  // Delta i is the time from the previous sample to sample i, so a sample lasts until the next one.
  let at = profile.startTime + (profile.timeDeltas[0] ?? 0);
  profile.samples.forEach((id, index) => {
    const next =
      index + 1 < profile.samples.length
        ? at + (profile.timeDeltas[index + 1] ?? 0)
        : Math.max(at, profile.endTime);
    selfMs.set(id, (selfMs.get(id) ?? 0) + Math.max(0, next - at) / 1_000);
    at = next;
  });

  const childIds = new Set(profile.nodes.flatMap((node) => node.children ?? []));
  const roots = profile.nodes.filter((node) => !childIds.has(node.id));
  const childrenOf = (node: ProfileNode) =>
    (node.children ?? []).flatMap((id) => nodes.get(id) ?? []);

  const functions = new Map<string, { frame: Frame; selfMs: number; inclusiveMs: number }>();
  const outside = new Map<string, number>();
  const totalMs = new Map<number, number>();
  const open = new Set<string>();
  // V8 records at most 255 frames per stack, so recursion stays shallow.
  const visit = (node: ProfileNode): number => {
    const { callFrame: frame } = node;
    const own = selfMs.get(node.id) ?? 0;
    const pseudo = isPseudo(frame);
    if (pseudo) outside.set(frame.functionName, (outside.get(frame.functionName) ?? 0) + own);
    const key = JSON.stringify([
      frame.functionName,
      frame.scriptId,
      frame.lineNumber,
      frame.columnNumber,
    ]);
    // Count a recursive function's inclusive time once, at its outermost call.
    const outermost = !pseudo && !open.has(key);
    if (outermost) open.add(key);
    const total = childrenOf(node).reduce((sum, child) => sum + visit(child), own);
    if (outermost) open.delete(key);
    totalMs.set(node.id, total);
    if (!pseudo) {
      const entry = functions.get(key) ?? { frame, selfMs: 0, inclusiveMs: 0 };
      entry.selfMs += own;
      if (outermost) entry.inclusiveMs += total;
      functions.set(key, entry);
    }
    return total;
  };
  const sampledMs = roots.reduce((sum, root) => sum + visit(root), 0);

  const ranked = (by: "selfMs" | "inclusiveMs", limit: number) =>
    [...functions.values()]
      .filter((entry) => entry[by] > 0)
      .toSorted((a, b) => b[by] - a[by])
      .slice(0, limit)
      .map(({ frame, selfMs: self, inclusiveMs }): ProfiledFunction => ({
        name: nameOf(frame),
        url: frame.url,
        line: frame.lineNumber + 1,
        column: frame.columnNumber + 1,
        selfMs: round(self),
        inclusiveMs: round(inclusiveMs),
      }));

  const heaviest = (candidates: ReadonlyArray<ProfileNode>) =>
    candidates
      .filter((node) => !isPseudo(node.callFrame))
      .reduce<ProfileNode | undefined>(
        (best, node) =>
          (totalMs.get(node.id) ?? 0) > (best ? (totalMs.get(best.id) ?? 0) : 0) ? node : best,
        undefined,
      );
  const heaviestPaths: Array<CpuProfileSummary["heaviestPaths"][number]> = [];
  const entries = roots.flatMap((root) => (isPseudo(root.callFrame) ? childrenOf(root) : [root]));
  while (heaviestPaths.length < HEAVIEST_PATHS) {
    const path: ProfileNode[] = [];
    let next = heaviest(entries);
    while (next !== undefined) {
      path.push(next);
      const callee = heaviest(childrenOf(next));
      const enough = (totalMs.get(next.id) ?? 0) * DOMINANT_SHARE;
      next = callee !== undefined && (totalMs.get(callee.id) ?? 0) >= enough ? callee : undefined;
    }
    const end = path.at(-1);
    if (end === undefined) break;
    const ms = totalMs.get(end.id) ?? 0;
    const frames = path.map((node) => describe(node.callFrame));
    heaviestPaths.push({
      ms: round(ms),
      frames:
        frames.length <= PATH_FRAMES
          ? frames
          : [
              ...frames.slice(0, 3),
              `… ${frames.length - PATH_FRAMES + 1} more`,
              ...frames.slice(4 - PATH_FRAMES),
            ],
    });
    // Remove this path's time so the next pass finds a different part of the tree.
    for (const node of path) totalMs.set(node.id, (totalMs.get(node.id) ?? 0) - ms);
  }

  const outsideMs = (name: string) => outside.get(name) ?? 0;
  const busyMs = sampledMs - outsideMs(IDLE) - outsideMs(ROOT);
  return {
    sampledMs: round(sampledMs),
    busyShare: sampledMs === 0 ? 0 : Math.round((busyMs / sampledMs) * 1_000) / 1_000,
    javascriptMs: round([...functions.values()].reduce((sum, entry) => sum + entry.selfMs, 0)),
    garbageCollectorMs: round(outsideMs(GARBAGE_COLLECTOR)),
    nativeMs: round(outsideMs(NATIVE)),
    topSelf: ranked("selfMs", TOP_SELF),
    topInclusive: ranked("inclusiveMs", TOP_INCLUSIVE),
    heaviestPaths,
  };
}
