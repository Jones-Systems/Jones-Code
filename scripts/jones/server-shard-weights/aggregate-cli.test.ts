// oxlint-disable effecttsgo/node-builtin-import -- Fixtures lay out downloaded artifacts in a per-test temporary directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  CAPTURE_FILE_NAME,
  captureArtifactName,
  decideAggregate,
  formatSummary,
  readCaptures,
  type AggregateInputs,
} from "./aggregate-cli.ts";
import { CAPTURE_IDENTITY_FILES, CAPTURE_SCHEMA, type CaptureHeader } from "./capture.ts";
import { parseWeightsEnvelope, weightsDigest, type WeightsInput } from "./envelope.ts";

const SHA = "c".repeat(40);
const RUNTIME = { mode: "runtime", sourceRunId: "500", digest: "d".repeat(64) } as const;

interface CaptureOptions {
  oracleEvent?: "schedule" | "workflow_dispatch";
  shardCount?: number;
  attempt?: number;
  weightsInput?: WeightsInput;
}

/** Shard `i` of `shardCount` runs one file, `src/s<i>.test.ts`, in i seconds after 100 ms. */
function capture(shardIndex: number, options: CaptureOptions = {}): string {
  const { shardCount = 6, attempt = 1, weightsInput = { mode: "checked-in" } } = options;
  const path = `src/s${shardIndex}.test.ts`;
  const header: CaptureHeader = {
    type: "header",
    schema: CAPTURE_SCHEMA,
    checkoutSha: SHA,
    githubSha: SHA,
    repository: "Jones-Systems/Jones-Code",
    workflowRef: options.oracleEvent
      ? "Jones-Systems/Jones-Code/.github/workflows/jones-nightly-oracle.yml@refs/heads/main"
      : "Jones-Systems/Jones-Code/.github/workflows/ci.yml@refs/heads/main",
    event: options.oracleEvent ?? "push",
    ref: "refs/heads/main",
    runId: "600",
    runAttempt: attempt,
    shardIndex,
    shardCount,
    runner: { image: "ubuntu24", imageVersion: "20261012.1", release: "6.11" },
    tools: { node: "v24.13.1", vitest: "5.0.1", vitePlus: "1.0.0" },
    identities: Object.fromEntries(CAPTURE_IDENTITY_FILES.map((file) => [file, "e".repeat(64)])),
    fileParallelism: false,
    filters: {
      filenamePatterns: [],
      testNamePattern: null,
      projects: [],
      tagsFilter: [],
      changed: null,
      related: [],
      targetedFiles: 0,
    },
    weightsInput,
    manifest: Array.from({ length: shardCount }, (_, i) => `src/s${i + 1}.test.ts`),
  };
  const base = { type: "module", path, state: "passed", errorCount: 0, errors: [] };
  const end = 100 + 1000 * shardIndex;
  const diagnostic = {
    duration: 1,
    setupDuration: 1,
    collectDuration: 1,
    prepareDuration: 1,
    environmentSetupDuration: 1,
  };
  return [
    header,
    { ...base, event: "queued", elapsedMs: 100, state: "queued" },
    { ...base, event: "collected", elapsedMs: 110 },
    { ...base, event: "start", elapsedMs: 111 },
    { ...base, event: "end", elapsedMs: end, diagnostic },
    {
      type: "terminal",
      reason: "passed",
      unhandledErrorCount: 0,
      completedFiles: [path],
      elapsedMs: end + 30,
    },
  ]
    .map((record) => JSON.stringify(record))
    .join("\n")
    .concat("\n");
}

function shards(indexes: number[], options: CaptureOptions = {}): Map<number, string> {
  return new Map(indexes.map((index) => [index, capture(index, options)]));
}

const ALL = [1, 2, 3, 4, 5, 6];

function inputs(overrides: Partial<AggregateInputs> = {}): AggregateInputs {
  return {
    testResult: "success",
    shardCount: 6,
    runAttempt: 1,
    runId: "600",
    repository: "Jones-Systems/Jones-Code",
    sha: SHA,
    selection: { mode: "checked-in", digest: "", sourceRunId: "" },
    captures: shards(ALL),
    ...overrides,
  };
}

describe("decideAggregate", () => {
  it.each(["schedule", "workflow_dispatch"] as const)(
    "publishes %s oracle weights only for eight complete serial captures",
    (oracleEvent) => {
      const captures = shards([...ALL, 7, 8], { shardCount: 8, oracleEvent });
      const measure = () => decideAggregate(inputs({ shardCount: 8, captures }));
      const result = measure();
      expect(result.status).toBe("published");
      if (result.status !== "published") throw new Error(result.reason);
      expect(parseWeightsEnvelope(result.text).source).toMatchObject({
        event: oracleEvent,
        workflowRef:
          "Jones-Systems/Jones-Code/.github/workflows/jones-nightly-oracle.yml@refs/heads/main",
        shardCount: 8,
        fileCount: 8,
        weightsInput: { mode: "checked-in" },
      });
      const last = captures.get(8)!;
      captures.delete(8);
      expect(measure()).toMatchObject({
        status: "rejected",
        reason: expect.stringContaining("missing-shard"),
      });
      captures.set(8, last.replace('"fileParallelism":false', '"fileParallelism":true'));
      expect(measure()).toMatchObject({
        status: "rejected",
        reason: expect.stringContaining("parallel-execution"),
      });
    },
  );

  it.each(["failure", "cancelled", "skipped", ""])(
    "treats server tests that ended %j as no measurement",
    (testResult) => {
      expect(decideAggregate(inputs({ testResult, captures: new Map() }))).toMatchObject({
        status: "ineligible",
        exitCode: 0,
      });
    },
  );

  it("treats a rerun of only some shards as no measurement", () => {
    const outcome = decideAggregate(
      inputs({ runAttempt: 2, captures: shards([2, 5], { attempt: 2 }) }),
    );
    expect(outcome).toMatchObject({ status: "ineligible", exitCode: 0 });
  });

  it("qualifies complete mixed evidence without publishing timing weights", () => {
    const baseline = inputs();
    const receipt = JSON.stringify({
      schema: "jones.server-result-cache/v1",
      commit: baseline.sha,
      run: baseline.runId,
      attempt: String(baseline.runAttempt),
      shard: "6/6",
      weightsDigest: null,
    });
    const cacheReceipts = new Map([[6, receipt]]);
    expect(
      decideAggregate(inputs({ captures: shards([1, 2, 3, 4, 5]), cacheReceipts })),
    ).toMatchObject({
      status: "ineligible",
      exitCode: 0,
      reason: expect.stringContaining("per-file"),
    });
    expect(
      decideAggregate(inputs({ captures: shards([1, 2, 3, 4]), cacheReceipts })),
    ).toMatchObject({ status: "rejected", reason: expect.stringContaining("missing-shard") });
    expect(decideAggregate(inputs({ cacheReceipts }))).toMatchObject({
      status: "rejected",
      reason: expect.stringContaining("conflicting evidence"),
    });
    expect(
      decideAggregate(
        inputs({ captures: shards([1, 2, 3, 4, 5]), cacheReceipts: new Map([[6, "{}"]]) }),
      ),
    ).toMatchObject({
      status: "rejected",
      reason: expect.stringContaining("invalid cache receipt"),
    });
  });

  describe("parallel lane evidence", () => {
    const consumer = { commit: SHA, run: "600", attempt: "1" };
    const outcome = { caseDigest: "c".repeat(64), passed: 3, skipped: 0, failed: 0 };

    /** What the hosted lane runner writes for shard `index` of 6 when no file was reused. */
    function parallel(index: number, change: (value: Record<string, any>) => void = () => {}) {
      const value: Record<string, any> = {
        schema: "jones.server-result-cache/v1",
        ...consumer,
        shard: `${index}/6`,
        executionMode: "parallel",
        weightsDigest: null,
        elapsedMs: 1,
        cacheHits: 0,
        audit: null,
        restoredKey: null,
        r2: {
          mode: "fallback",
          reason: "rate-limited",
          detail: null,
          producer: null,
          manifestSha256: null,
          cached: 0,
          fresh: 2,
        },
        files: {
          [`src/a${index}.test.ts`]: { ...outcome, execution: "fresh", producer: consumer },
          [`src/b${index}.test.ts`]: { ...outcome, execution: "fresh", producer: consumer },
        },
      };
      change(value);
      return JSON.stringify(value);
    }
    const receipts = (indexes: number[], change?: (value: Record<string, any>) => void) =>
      new Map(indexes.map((index) => [index, parallel(index, change)]));

    it("leaves serial weights alone when every shard ran parallel lanes", () => {
      const outcome = decideAggregate(
        inputs({ captures: new Map(), cacheReceipts: receipts(ALL) }),
      );
      expect(outcome).toEqual({
        status: "ineligible",
        exitCode: 0,
        reason: "6 shards ran parallel lanes; serial weights are not rewritten",
      });
      expect(formatSummary(outcome)).toContain("serial weights are not rewritten");
    });

    it("keeps the per-file reason for mixed evidence", () => {
      expect(
        decideAggregate(
          inputs({ captures: shards([1, 2, 3, 4, 5]), cacheReceipts: receipts([6]) }),
        ),
      ).toMatchObject({
        status: "ineligible",
        exitCode: 0,
        reason: expect.stringContaining("per-file"),
      });
      // Receipts that never said they ran parallel keep the earlier wording.
      expect(
        decideAggregate(
          inputs({
            captures: new Map(),
            cacheReceipts: receipts(ALL, (value) => delete value.executionMode),
          }),
        ),
      ).toMatchObject({ status: "ineligible", reason: expect.stringContaining("per-file") });
    });

    it("still requires every shard on a first attempt and tolerates a partial rerun", () => {
      expect(
        decideAggregate(inputs({ captures: new Map(), cacheReceipts: receipts([1, 2, 3, 4, 5]) })),
      ).toMatchObject({ status: "rejected", reason: expect.stringContaining("missing-shard") });
      const rerun = (index: number) =>
        parallel(index, (value) => {
          value.attempt = "2";
          for (const file of Object.values<Record<string, any>>(value.files))
            file.producer = { ...consumer, attempt: "2" };
        });
      expect(
        decideAggregate(
          inputs({
            runAttempt: 2,
            captures: new Map(),
            cacheReceipts: new Map([
              [2, rerun(2)],
              [5, rerun(5)],
            ]),
          }),
        ),
      ).toMatchObject({
        status: "ineligible",
        exitCode: 0,
        reason: expect.stringContaining("reran 2 of 6 shards"),
      });
    });

    it("rejects any other execution mode and evidence from another run", () => {
      for (const executionMode of ["serial", "Parallel", "parallel ", "", null, 1, true, {}])
        expect(
          decideAggregate(
            inputs({
              captures: new Map(),
              cacheReceipts: receipts(ALL, (value) => (value.executionMode = executionMode)),
            }),
          ),
          JSON.stringify(executionMode),
        ).toMatchObject({
          status: "rejected",
          exitCode: 1,
          reason: expect.stringContaining("invalid cache receipt"),
        });
      for (const change of [
        (value: Record<string, any>) => (value.commit = "d".repeat(40)),
        (value: Record<string, any>) => (value.run = "601"),
        (value: Record<string, any>) => (value.attempt = "2"),
        (value: Record<string, any>) => (value.shard = "6/8"),
        (value: Record<string, any>) => (value.weightsDigest = "e".repeat(64)),
        (value: Record<string, any>) => (value.schema = "jones.server-result-cache/v2"),
      ])
        expect(
          decideAggregate(
            inputs({
              captures: new Map(),
              cacheReceipts: receipts([1, 2, 3, 4, 5], undefined).set(6, parallel(6, change)),
            }),
          ),
        ).toMatchObject({ status: "rejected", reason: expect.stringContaining("shard 6") });
      expect(
        decideAggregate(inputs({ captures: shards([3]), cacheReceipts: receipts(ALL) })),
      ).toMatchObject({
        status: "rejected",
        reason: expect.stringContaining("conflicting evidence for shard 3"),
      });
    });

    it("measures nothing when the server tests did not pass", () => {
      for (const testResult of ["failure", "cancelled", "skipped"])
        expect(
          decideAggregate(
            inputs({ testResult, captures: new Map(), cacheReceipts: receipts(ALL) }),
          ),
        ).toMatchObject({
          status: "ineligible",
          exitCode: 0,
          reason: expect.stringContaining("server tests ended"),
        });
    });
  });

  it("accepts only coherent R2 evidence and never turns it into timing weights", () => {
    const baseline = inputs();
    const consumer = {
      commit: baseline.sha,
      run: baseline.runId,
      attempt: String(baseline.runAttempt),
    };
    const producer = {
      repository: baseline.repository,
      commit: "b".repeat(40),
      run: "500",
      attempt: "1",
    };
    const outcome = { caseDigest: "c".repeat(64), passed: 3, skipped: 0, failed: 0 };
    const receipt = (change: (value: Record<string, any>) => void = () => {}) => {
      const value: Record<string, any> = {
        schema: "jones.server-result-cache/v1",
        ...consumer,
        shard: "6/6",
        weightsDigest: null,
        elapsedMs: 1,
        cacheHits: 1,
        audit: { file: "src/audit.test.ts", matched: true, expected: outcome },
        restoredKey: null,
        r2: {
          mode: "r2",
          reason: null,
          detail: null,
          producer,
          manifestSha256: "d".repeat(64),
          cached: 1,
          fresh: 2,
        },
        files: {
          "src/audit.test.ts": { ...outcome, execution: "fresh", producer: consumer },
          "src/fresh.test.ts": { ...outcome, execution: "fresh", producer: consumer },
          "src/reused.test.ts": { ...outcome, execution: "cached", producer },
        },
      };
      change(value);
      return new Map([[6, JSON.stringify(value)]]);
    };
    const decide = (cacheReceipts: ReadonlyMap<number, string>) =>
      decideAggregate(inputs({ captures: shards([1, 2, 3, 4, 5]), cacheReceipts }));

    expect(decide(receipt())).toMatchObject({ status: "ineligible", exitCode: 0 });
    const rejected: [string, (value: Record<string, any>) => void][] = [
      ["a reused file with no audit", (value) => (value.audit = null)],
      ["an audit that disagreed", (value) => (value.audit.matched = false)],
      ["an audit that was not run fresh", (value) => (value.audit.file = "src/reused.test.ts")],
      [
        "a reused file attributed to this run",
        (value) => (value.files["src/reused.test.ts"].producer = consumer),
      ],
      [
        "a fresh file attributed to main",
        (value) => (value.files["src/fresh.test.ts"].producer = producer),
      ],
      ["a miscounted hit total", (value) => (value.cacheHits = 2)],
      ["a miscounted fresh total", (value) => (value.r2.fresh = 3)],
      ["a manifest digest that is not SHA-256", (value) => (value.r2.manifestSha256 = "nope")],
      [
        "an unknown execution",
        (value) => (value.files["src/fresh.test.ts"].execution = "replayed"),
      ],
      [
        "a fallback that claims reused files",
        (value) => Object.assign(value.r2, { mode: "fallback", producer: null }),
      ],
    ];
    for (const [name, change] of rejected)
      expect(decide(receipt(change)), name).toMatchObject({
        status: "rejected",
        reason: expect.stringContaining("invalid cache receipt"),
      });
    const fallback = receipt((value) => {
      value.cacheHits = 0;
      value.audit = null;
      value.r2 = {
        mode: "fallback",
        reason: "rate-limited",
        detail: null,
        producer: null,
        manifestSha256: null,
        cached: 0,
        fresh: 3,
      };
      value.files["src/reused.test.ts"] = { ...outcome, execution: "fresh", producer: consumer };
    });
    expect(decide(fallback)).toMatchObject({ status: "ineligible", exitCode: 0 });
  });

  it("publishes a full rerun as that attempt's measurement", () => {
    const rerun = shards(ALL, { attempt: 2 });
    const outcome = decideAggregate(inputs({ runAttempt: 2, captures: rerun }));

    expect(outcome.status).toBe("published");
    if (outcome.status !== "published") return;
    expect(parseWeightsEnvelope(outcome.text).source.runAttempt).toBe(2);
  });

  it("publishes complete passing captures as a combined weights file", () => {
    const outcome = decideAggregate(inputs());

    expect(outcome).toMatchObject({ status: "published", exitCode: 0 });
    if (outcome.status !== "published") return;
    const envelope = parseWeightsEnvelope(outcome.text);
    expect(envelope.weights).toEqual(
      Object.fromEntries(ALL.map((index) => [`src/s${index}.test.ts`, index])),
    );
    expect(outcome.digest).toBe(weightsDigest(outcome.text));
    expect(outcome.overhead.map((shard) => shard.shardIndex)).toEqual(ALL);
  });

  it("publishes captures that used the selected runtime weights", () => {
    const outcome = decideAggregate(
      inputs({
        selection: { mode: "runtime", digest: RUNTIME.digest, sourceRunId: "500" },
        captures: shards(ALL, { weightsInput: RUNTIME }),
      }),
    );
    expect(outcome.status).toBe("published");
  });

  it.each<[string, Partial<AggregateInputs>]>([
    ["a missing first-attempt shard", { captures: shards([1, 2, 3, 4, 5]) }],
    ["a corrupt capture", { captures: new Map([...shards(ALL), [3, "{}"]]) }],
    ["captures from another run", { runId: "601" }],
    ["captures of another commit", { sha: "f".repeat(40) }],
    ["captures from another attempt", { runAttempt: 2, captures: shards(ALL) }],
    [
      "captures that ignored the selected weights",
      { selection: { mode: "runtime", digest: "d".repeat(64), sourceRunId: "500" } },
    ],
    ["captures that used unselected weights", { captures: shards(ALL, { weightsInput: RUNTIME }) }],
  ])("fails the job for %s after passing tests", (_name, overrides) => {
    expect(decideAggregate(inputs(overrides))).toMatchObject({ status: "rejected", exitCode: 1 });
  });
});

describe("readCaptures", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
  });

  it("reads this attempt's shard artifacts and ignores the rest", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jones-captures-"));
    roots.push(root);
    const place = (name: string, text: string) => {
      NodeFS.mkdirSync(NodePath.join(root, name));
      NodeFS.writeFileSync(NodePath.join(root, name, CAPTURE_FILE_NAME), text);
    };
    for (const index of [1, 2, 4]) {
      place(captureArtifactName(2, index, 6), `attempt 2 shard ${index}`);
    }
    place(captureArtifactName(1, 3, 6), "attempt 1 shard 3");
    place(captureArtifactName(2, 3, 8), "attempt 2 shard 3 of 8");

    expect(readCaptures(root, { attempt: 2, shardCount: 6 })).toEqual(
      new Map([
        [1, "attempt 2 shard 1"],
        [2, "attempt 2 shard 2"],
        [4, "attempt 2 shard 4"],
      ]),
    );
  });
});

describe("formatSummary", () => {
  it("reports startup and final tail per shard for a published measurement", () => {
    const summary = formatSummary(decideAggregate(inputs()));

    expect(summary).toContain("`published`");
    expect(summary).toContain("| 3 | 1 | 0.1 | 0.0 | 3.1 |");
  });

  it("states why nothing was published", () => {
    expect(formatSummary(decideAggregate(inputs({ testResult: "failure" })))).toContain(
      "server tests ended failure",
    );
  });
});
