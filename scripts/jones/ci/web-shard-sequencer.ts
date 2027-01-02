// oxlint-disable effecttsgo/node-builtin-import -- Vitest loads this sequencer from the Vite config outside any Effect runtime.
import * as NodePath from "node:path";

import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

import webShardWeights from "./web-shard-weights.json" with { type: "json" };

// Fallback test execution durations for newly added files (medians from CI runs).
export const DEFAULT_WEB_BROWSER_SECONDS = 1.0;
export const DEFAULT_WEB_UNIT_SECONDS = 0.05;

// Per-file import/transform/setup overhead so LPT balances both execution time and file count.
export const WEB_BROWSER_FILE_OVERHEAD_SECONDS = 2.5;
export const WEB_UNIT_FILE_OVERHEAD_SECONDS = 0.5;

const BROWSER_TEST_PATTERN = /\.browser\.test\.[cm]?[jt]sx?$/;

const recordedWebSeconds: Readonly<Record<string, number>> = webShardWeights;

type ShardableSpecification = Pick<TestSpecification, "moduleId"> & {
  readonly project?: {
    readonly name?: string;
    readonly config?: {
      readonly root?: string;
      readonly isolate?: boolean;
      readonly browser?: { readonly enabled?: boolean };
      readonly sequence?: { readonly groupOrder?: number };
    };
  };
  readonly pool?: string;
};

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isBrowserSpecification(spec: ShardableSpecification): boolean {
  const configured = spec.project?.config?.browser?.enabled;
  if (typeof configured === "boolean") {
    return configured;
  }
  return BROWSER_TEST_PATTERN.test(spec.moduleId);
}

export function webSpecificationKey(root: string, spec: ShardableSpecification): string {
  const baseRoot = spec.project?.config?.root || root;
  return NodePath.relative(baseRoot, spec.moduleId).replaceAll("\\", "/");
}

export function resolveWebSpecificationWeight(
  key: string,
  isBrowser: boolean,
  weights: Readonly<Record<string, number>> = recordedWebSeconds,
): number {
  const fallback = isBrowser ? DEFAULT_WEB_BROWSER_SECONDS : DEFAULT_WEB_UNIT_SECONDS;
  const overhead = isBrowser ? WEB_BROWSER_FILE_OVERHEAD_SECONDS : WEB_UNIT_FILE_OVERHEAD_SECONDS;
  const raw = Object.hasOwn(weights, key) ? weights[key] : undefined;
  const recorded = typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : fallback;
  return recorded + overhead;
}

function lptPartitionBucket<T extends ShardableSpecification>(
  entries: ReadonlyArray<{
    readonly spec: T;
    readonly key: string;
    readonly projectName: string;
    readonly weight: number;
  }>,
  index: number,
  count: number,
  startOffset = 0,
): T[] {
  const sorted = entries.toSorted(
    (a, b) =>
      b.weight - a.weight ||
      compareStrings(a.key, b.key) ||
      compareStrings(a.projectName, b.projectName),
  );
  const loads = Array.from({ length: count }, () => 0);
  const picked: T[] = [];
  for (const entry of sorted) {
    let lightest = startOffset % count;
    let least = loads[lightest]!;
    for (let slot = 1; slot < count; slot++) {
      const candidate = (startOffset + slot) % count;
      const load = loads[candidate]!;
      if (load < least) {
        least = load;
        lightest = candidate;
      }
    }
    loads[lightest] = least + entry.weight;
    if (lightest === index - 1) {
      picked.push(entry.spec);
    }
  }
  return picked;
}

/**
 * Deterministic Longest-Processing-Time (LPT) shard partitioner for `apps/web`.
 * Browser specs (chromium + chromium touch) and unit specs are balanced in
 * separate LPT pools so every shard receives even browser and unit load.
 */
export function partitionWebSpecifications<T extends ShardableSpecification>(
  files: readonly T[],
  {
    index,
    count,
    root,
    weights = recordedWebSeconds,
  }: {
    readonly index: number;
    readonly count: number;
    readonly root: string;
    readonly weights?: Readonly<Record<string, number>>;
  },
): T[] {
  if (count <= 1) {
    return index === 1 ? files.slice() : [];
  }
  const browserEntries: Array<{
    readonly spec: T;
    readonly key: string;
    readonly projectName: string;
    readonly weight: number;
  }> = [];
  const unitEntries: Array<{
    readonly spec: T;
    readonly key: string;
    readonly projectName: string;
    readonly weight: number;
  }> = [];
  for (const spec of files) {
    const isBrowser = isBrowserSpecification(spec);
    const key = webSpecificationKey(root, spec);
    const entry = {
      spec,
      key,
      projectName: spec.project?.name ?? "",
      weight: resolveWebSpecificationWeight(key, isBrowser, weights),
    };
    if (isBrowser) {
      browserEntries.push(entry);
    } else {
      unitEntries.push(entry);
    }
  }
  return [
    ...lptPartitionBucket(browserEntries, index, count, 0),
    ...lptPartitionBucket(unitEntries, index, count, browserEntries.length % count),
  ];
}

function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const result = items.slice();
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    const current = result[i]!;
    result[i] = result[j]!;
    result[j] = current;
  }
  return result;
}

export function cliFileShuffleOverride(
  argv: readonly string[] = process.argv,
): boolean | undefined {
  let shuffle: boolean | undefined;
  let sawTestsOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--sequence.shuffle" || arg === "--sequence.shuffle.files") {
      const next = argv[i + 1];
      if (next === "true" || next === "false") {
        shuffle = next === "true";
        i += 1;
      } else {
        shuffle = true;
      }
    } else if (arg === "--sequence.shuffle=true" || arg === "--sequence.shuffle.files=true") {
      shuffle = true;
    } else if (
      arg === "--no-sequence.shuffle" ||
      arg === "--sequence.shuffle=false" ||
      arg === "--no-sequence.shuffle.files" ||
      arg === "--sequence.shuffle.files=false"
    ) {
      shuffle = false;
    } else if (arg === "--sequence.shuffle.tests" || arg === "--sequence.shuffle.tests=true") {
      sawTestsOnly = true;
    }
  }
  if (shuffle !== undefined) {
    return shuffle;
  }
  return sawTestsOnly ? false : undefined;
}

export function cliRequestsFileShuffle(argv: readonly string[] = process.argv): boolean {
  return cliFileShuffleOverride(argv) === true;
}

function cliRequestsShard(argv: readonly string[] = process.argv): boolean {
  return argv.some((arg) => arg === "--shard" || arg.startsWith("--shard="));
}

export function webTestSequence({ argv = process.argv }: { argv?: readonly string[] } = {}): {
  sequencer?: typeof WebWeightedShardSequencer;
} {
  // Without --shard, let Vitest's native RandomSequencer handle --sequence.shuffle directly.
  if (!cliRequestsShard(argv) && cliRequestsFileShuffle(argv)) {
    return {};
  }
  return { sequencer: WebWeightedShardSequencer };
}

// LPT shard and execution-order sequencer: splits browser and unit pools evenly and starts
// heaviest recorded files first so small `.cases.tsx` wrappers do not leave single-worker tails.
export class WebWeightedShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    return partitionWebSpecifications(files, {
      index,
      count,
      root: this.ctx.config.root,
    });
  }

  override async sort(files: TestSpecification[]) {
    const { sequence } = this.ctx.config;
    const shuffleConfig = sequence.shuffle as boolean | { readonly files?: boolean } | undefined;
    const cliOverride = cliFileShuffleOverride();
    const shouldShuffleFiles =
      cliOverride !== undefined
        ? cliOverride
        : shuffleConfig === true ||
          (typeof shuffleConfig === "object" && shuffleConfig?.files === true);
    if (shouldShuffleFiles) {
      const canonical = files.toSorted(
        (a, b) =>
          compareStrings(a.project.name, b.project.name) ||
          compareStrings(a.moduleId, b.moduleId) ||
          compareStrings(a.pool, b.pool),
      );
      return seededShuffle(canonical, sequence.seed);
    }

    const cache = this.ctx.cache;
    const entries = files.map((spec) => {
      const isBrowser = isBrowserSpecification(spec);
      const key = webSpecificationKey(this.ctx.config.root, spec);
      const cached = cache?.getTestSpecificationResult(spec);
      const effectiveSeconds =
        typeof cached?.duration === "number" &&
        Number.isFinite(cached.duration) &&
        cached.duration >= 0
          ? cached.duration / 1000
          : resolveWebSpecificationWeight(key, isBrowser);
      return {
        spec,
        key,
        groupOrder: spec.project.config.sequence.groupOrder,
        projectName: spec.project.name,
        isolate: spec.project.config.isolate,
        failed: cached?.failed ?? false,
        effectiveSeconds,
      };
    });

    return entries
      .toSorted((a, b) => {
        if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
        if (a.projectName !== b.projectName) return compareStrings(a.projectName, b.projectName);
        if (a.isolate !== b.isolate) return a.isolate ? -1 : 1;
        if (a.failed !== b.failed) return a.failed ? -1 : 1;
        if (a.effectiveSeconds !== b.effectiveSeconds) {
          return b.effectiveSeconds - a.effectiveSeconds;
        }
        return compareStrings(a.key, b.key);
      })
      .map((entry) => entry.spec);
  }
}
