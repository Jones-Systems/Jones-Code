// oxlint-disable effecttsgo/node-builtin-import -- Invoke the standalone Node selector with isolated Actions output files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  manifestDigest,
  serializeWeightsEnvelope,
  sha256,
  weightsDigest,
  type WeightsSource,
} from "./envelope.ts";
import {
  MAX_SOURCE_RUNS,
  MAX_TRANSPORT_BYTES,
  SelectionRefusal,
  WEIGHTS_FILE_NAME,
  formatOutputs,
  formatSummary,
  parseShardCount,
  readSingleZipEntry,
  restActionsClient,
  selectWeights,
  type ActionsClient,
  type RunArtifact,
  type Selection,
  type WorkflowRun,
} from "./select.ts";

const REPO = "Jones-Systems/Jones-Code";
const CURRENT = "9000";
const REPOSITORY_ID = 1394424242;
const ORACLE = ".github/workflows/jones-nightly-oracle.yml";

/** A one-file zip archive, as upload-artifact produces for a single file. */
function zip(entries: { name: string; content: string; method?: 0 | 8 }[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, content, method = 8 } of entries) {
    const data = Buffer.from(content);
    const stored = method === 8 ? NodeZlib.deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(NodeZlib.crc32(data), 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(NodeZlib.crc32(data), 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, stored);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function run(id: number, overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id,
    run_attempt: 1,
    event: "push",
    head_branch: "main",
    head_sha: String(id).padStart(40, "0"),
    path: ".github/workflows/ci.yml",
    status: "completed",
    conclusion: "success",
    repository: { id: REPOSITORY_ID, full_name: REPO },
    head_repository: { id: REPOSITORY_ID, full_name: REPO },
    run_started_at: "2026-11-28T10:00:00Z",
    updated_at: "2026-11-28T10:30:00Z",
    ...overrides,
  };
}

interface WeightsOptions {
  attempt?: number;
  files?: string[];
  change?: Partial<WeightsSource>;
}

function weightsText(source: WorkflowRun, options: WeightsOptions = {}): string {
  const { attempt = 1, files = ["src/a.test.ts", "src/b.test.ts"], change = {} } = options;
  return serializeWeightsEnvelope({
    schema: "jones.server-shard-weights/v1",
    semantics: "wall-seconds",
    source: {
      repository: REPO,
      workflowRef: `${REPO}/${source.path}@refs/heads/main`,
      runId: String(source.id),
      runAttempt: attempt,
      event: source.event,
      ref: "refs/heads/main",
      headSha: source.head_sha,
      shardCount: 8,
      fileCount: files.length,
      manifestDigest: manifestDigest(files),
      weightsInput: { mode: "checked-in" },
      ...change,
    },
    weights: Object.fromEntries(files.map((file, i) => [file, (i % 500) + 1])),
  });
}

type PublishedArtifact = Partial<RunArtifact> & { archive?: Uint8Array | undefined };

interface Published {
  run: WorkflowRun;
  originalAttempt?: WorkflowRun;
  artifacts?: PublishedArtifact[];
}

/** An Actions API whose runs, artifacts and archives come from `published`. */
function fakeClient(
  published: Published[],
  failures: {
    oracle?: boolean;
    list?: boolean;
    download?: boolean;
    originalAttempt?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const archives = new Map<number, Uint8Array>();
  let nextId = 1;
  const artifactsByRun = new Map(
    published.map(({ run, artifacts = [] }): [number, RunArtifact[]] => [
      run.id,
      artifacts.map(({ archive, ...artifact }) => {
        const id = artifact.id ?? nextId++;
        if (archive) archives.set(id, archive);
        return {
          id,
          name: "server-shard-weights-a1",
          size_in_bytes: archive?.length ?? 0,
          expired: false,
          created_at: run.updated_at!,
          expires_at: "2099-01-01T00:00:00Z",
          digest: `sha256:${sha256(archive ?? "")}`,
          workflow_run: {
            id: run.id,
            head_sha: run.head_sha,
            head_branch: "main",
            repository_id: REPOSITORY_ID,
            head_repository_id: REPOSITORY_ID,
          },
          ...artifact,
        } satisfies RunArtifact;
      }),
    ]),
  );
  const client: ActionsClient = {
    listOracleRuns: async () => {
      calls.push("oracle");
      if (failures.oracle) throw new Error("oracle returned 502");
      return published.map(({ run }) => run).filter(({ path }) => path === ORACLE);
    },
    listSourceRuns: async (limit, range) => {
      calls.push(range ? `history ${range.created}` : `list ${limit}`);
      if (failures.list) throw new Error("/actions/workflows/ci.yml/runs returned 502");
      const runs = published.map(({ run }) => run).filter(({ path }) => path !== ORACLE);
      if (!range) return runs;
      const [start = "", end = ""] = range.created.split("..");
      return runs.filter(
        ({ created_at }) => created_at && start <= created_at && created_at <= end,
      );
    },
    getRun: async (runId) => {
      calls.push(`get ${runId}`);
      const found = published.find(({ run }) => String(run.id) === runId);
      if (!found) throw new Error(`/actions/runs/${runId} returned 404`);
      return found.run;
    },
    getOriginalAttempt: async (runId) => {
      calls.push(`attempt 1 of ${runId}`);
      if (failures.originalAttempt) throw new Error("original attempt returned 404");
      const found = published.find(({ run }) => String(run.id) === runId);
      if (!found) throw new Error("run not found");
      return found.originalAttempt ?? found.run;
    },
    listArtifacts: async (runId, filter) => {
      calls.push(`artifacts ${runId}`);
      const artifacts = artifactsByRun.get(Number(runId)) ?? [];
      return artifacts.filter(({ name }) => name === filter.name);
    },
    downloadArtifact: async (artifactId) => {
      calls.push(`download ${artifactId}`);
      if (failures.download) throw new Error("artifact download returned 500");
      const archive = archives.get(artifactId);
      if (!archive) throw new Error("artifact download returned 404");
      return archive;
    },
  };
  return { client, calls };
}

const archiveOf = (text: string) => zip([{ name: WEIGHTS_FILE_NAME, content: text }]);
const valid = (source: WorkflowRun, attempt = 1): Published => ({
  run: source,
  artifacts: [
    {
      name: `server-shard-weights-a${attempt}`,
      archive: archiveOf(weightsText(source, { attempt })),
    },
  ],
});
const artifactOf = (source: WorkflowRun) => valid(source).artifacts![0]!;
const options = { repository: REPO, currentRunId: CURRENT };

function oracleRun(id: number, overrides: Partial<WorkflowRun> = {}) {
  return run(id, { path: ORACLE, event: "schedule", ...overrides });
}

describe("nightly oracle weights", () => {
  it.each(["schedule", "workflow_dispatch"])(
    "prefers a complete %s attempt over main pushes and the PR anchor",
    async (event) => {
      const source = oracleRun(8003, { event, run_attempt: 2 });
      const { client, calls } = fakeClient([valid(original), valid(source, 2)]);
      const selection = await selectWeights(client, prOptions);
      expect(selection).toMatchObject({
        mode: "runtime",
        sourceRunId: "8003",
        artifactName: "server-shard-weights-a2",
        digest: weightsDigest(weightsText(source, { attempt: 2 })),
      });
      expect(calls).toEqual(["oracle", "artifacts 8003", "download 2"]);
    },
  );

  it.each<[string, Partial<WorkflowRun>]>([
    ["push", { event: "push" }],
    ["other branch", { head_branch: "dev" }],
    ["fork", { head_repository: { id: 42, full_name: REPO } }],
    ["other repository", { repository: { id: REPOSITORY_ID, full_name: "other/repo" } }],
    ["failed run", { conclusion: "failure" }],
    ["missing attempt", { run_attempt: 0 }],
  ])("rejects a nightly %s before reading its artifacts", async (_, overrides) => {
    const { client, calls } = fakeClient([valid(oracleRun(8003, overrides)), valid(run(8002))]);
    expect(await selectWeights(client, options)).toMatchObject({ sourceRunId: "8002" });
    expect(calls).not.toContain("artifacts 8003");
  });

  it.each<[string, Partial<WeightsSource>]>([
    ["partial capture", { shardCount: 7 }],
    ["wrong workflow", { workflowRef: `${REPO}/.github/workflows/ci.yml@refs/heads/main` }],
    ["wrong event", { event: "workflow_dispatch" }],
    ["wrong SHA", { headSha: "f".repeat(40) }],
    ["wrong attempt", { runAttempt: 2 }],
    ["different run", { runId: "1" }],
    [
      "unexpected input",
      { weightsInput: { mode: "runtime", sourceRunId: "1", digest: "a".repeat(64) } },
    ],
  ])("skips a nightly envelope with %s", async (_, change) => {
    const source = oracleRun(8003);
    const archive = archiveOf(weightsText(source, { change }));
    const { client } = fakeClient([
      { run: source, artifacts: [{ archive }] },
      valid(oracleRun(8001)),
    ]);
    expect(await selectWeights(client, options)).toMatchObject({
      sourceRunId: "8001",
      skipped: [expect.stringContaining("records a different")],
    });
  });

  it("stops at five oracle runs and falls back to a serial push", async () => {
    const source = oracleRun(8010);
    const artifact = artifactOf(source);
    const { client, calls } = fakeClient([
      { run: source, artifacts: [{ ...artifact, digest: `sha256:${"0".repeat(64)}` }] },
      { run: oracleRun(8009), artifacts: [{ ...artifactOf(oracleRun(8009)), size_in_bytes: 1 }] },
      {
        run: oracleRun(8008),
        artifacts: [artifactOf(oracleRun(8008)), artifactOf(oracleRun(8008))],
      },
      {
        run: oracleRun(8007),
        artifacts: [{ archive: archiveOf(weightsText(oracleRun(8007)).trimEnd()) }],
      },
      { run: oracleRun(8006, { run_attempt: 2 }), artifacts: [artifactOf(oracleRun(8006))] },
      valid(oracleRun(8005)),
      valid(run(8004)),
    ]);
    const selection = await selectWeights(client, options);
    expect(selection).toMatchObject({
      sourceRunId: "8004",
      skipped: [
        expect.stringContaining("size or digest"),
        expect.stringContaining("size or digest"),
        expect.stringContaining("no unique"),
        expect.stringContaining("newline"),
        expect.stringContaining("no unique"),
      ],
    });
    expect(calls).not.toContain("artifacts 8005");
  });

  it("continues to main pushes after an oracle API error", async () => {
    const { client } = fakeClient([valid(run(8002))], { oracle: true });
    expect(await selectWeights(client, options)).toMatchObject({
      sourceRunId: "8002",
      skipped: [expect.stringContaining("502")],
    });
  });

  it("warns only beyond seven days from artifact creation", async () => {
    const source = oracleRun(8003);
    const { client } = fakeClient([valid(source)]);
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse(source.updated_at!) + 7 * 86400000);
    try {
      const selected = await selectWeights(client, options);
      expect(formatSummary(selected, 8)).not.toContain("Warning");
      now.mockReturnValue(Date.parse(source.updated_at!) + 7 * 86400000 + 1);
      expect(formatSummary(selected, 8)).toContain("more than 7 days old");
    } finally {
      now.mockRestore();
    }
  });

  it("reports a warning and emits usable checked-in outputs when the CLI has no token", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "weights-cli-"));
    try {
      const output = NodePath.join(root, "output");
      const summary = NodePath.join(root, "summary");
      const log = NodeChildProcess.execFileSync(
        process.execPath,
        [NodePath.join(import.meta.dirname, "select.ts")],
        {
          encoding: "utf8",
          env: {
            GITHUB_OUTPUT: output,
            GITHUB_STEP_SUMMARY: summary,
            GITHUB_REPOSITORY: REPO,
            GITHUB_RUN_ID: CURRENT,
          },
        },
      );
      expect(log).toContain("::warning::Using checked-in server shard weights");
      expect(NodeFS.readFileSync(summary, "utf8")).toContain("**Warning:** Using checked-in");
      expect(readOutputs(NodeFS.readFileSync(output, "utf8"))).toMatchObject({
        mode: "checked-in",
        shards: "[1,2,3,4,5,6,7,8]",
        weights: "",
      });
    } finally {
      NodeFS.rmSync(root, { recursive: true });
    }
  });
});

describe("selectWeights", () => {
  it("uses the newest qualifying main push with valid weights", async () => {
    const newest = run(8002);
    const { client } = fakeClient([valid(newest), valid(run(8001))]);

    const selection = await selectWeights(client, options);

    expect(selection).toMatchObject({
      mode: "runtime",
      sourceRunId: "8002",
      artifactName: "server-shard-weights-a1",
      text: weightsText(newest),
      digest: weightsDigest(weightsText(newest)),
      skipped: [],
    });
  });

  it("rejects an earlier attempt when the current attempt has no usable weights", async () => {
    const source = run(8002, { run_attempt: 3 });
    const { client } = fakeClient([
      {
        run: source,
        artifacts: [
          { name: "server-shard-weights-a1", archive: archiveOf(weightsText(source)) },
          {
            name: "server-shard-weights-a2",
            archive: archiveOf(weightsText(source, { attempt: 2 })),
          },
          { name: "server-shard-weights-a3", expired: true },
          { name: "server-timings-a3-s1-of-6" },
        ],
      },
    ]);

    const selection = await selectWeights(client, options);
    expect(selection).toMatchObject({ mode: "checked-in" });
  });

  it.each<[string, Partial<WorkflowRun>]>([
    ["a pull request run", { event: "pull_request" }],
    ["a dispatch run", { event: "workflow_dispatch" }],
    ["another branch", { head_branch: "feature" }],
    ["another workflow", { path: ".github/workflows/jones-update-qualification.yml" }],
    ["another repository", { repository: { full_name: "someone/fork" } }],
    ["a fork head", { head_repository: { full_name: "someone/fork" } }],
    ["a failed run", { conclusion: "failure" }],
    ["an unfinished run", { status: "in_progress", conclusion: null }],
    ["the current run", { id: Number(CURRENT) }],
  ])("skips %s", async (_name, overrides) => {
    const skippedRun = run(8002, overrides);
    const { client } = fakeClient([valid(skippedRun), valid(run(8001))]);

    const selection = await selectWeights(client, options);

    expect(selection).toMatchObject({ mode: "runtime", sourceRunId: "8001" });
    expect(selection.skipped).toHaveLength(1);
  });

  it.each<[string, (source: WorkflowRun) => Published]>([
    ["no weights artifact", (source) => ({ run: source })],
    [
      "an expired artifact",
      (source) => ({ run: source, artifacts: [{ ...artifactOf(source), expired: true }] }),
    ],
    [
      "an oversized artifact",
      (source) => ({
        run: source,
        artifacts: [{ ...artifactOf(source), size_in_bytes: 2_000_000 }],
      }),
    ],
    [
      "an artifact from another run",
      (source) => ({
        run: source,
        artifacts: [{ ...artifactOf(source), workflow_run: { id: 1 } }],
      }),
    ],
    [
      "an attempt the run never had",
      (source) => ({
        run: source,
        artifacts: [
          {
            name: "server-shard-weights-a2",
            archive: archiveOf(weightsText(source, { attempt: 2 })),
          },
        ],
      }),
    ],
    [
      "an archive with the wrong file",
      (source) => ({
        run: source,
        artifacts: [{ archive: zip([{ name: "other.json", content: weightsText(source) }]) }],
      }),
    ],
    [
      "invalid weights",
      (source) => ({ run: source, artifacts: [{ archive: archiveOf('{"schema":"x"}\n') }] }),
    ],
    [
      "weights too large to hand to the shards",
      (source) => {
        const files = Array.from({ length: 2000 }, (_, i) => `src/${"x".repeat(60)}${i}.test.ts`);
        const text = weightsText(source, { files });
        expect(Buffer.byteLength(text)).toBeGreaterThan(MAX_TRANSPORT_BYTES);
        return { run: source, artifacts: [{ archive: archiveOf(text) }] };
      },
    ],
  ])("skips a run with %s", async (_name, publish) => {
    const { client } = fakeClient([publish(run(8002)), valid(run(8001))]);

    const selection = await selectWeights(client, options);

    expect(selection).toMatchObject({ mode: "runtime", sourceRunId: "8001" });
    expect(selection.skipped).toEqual([expect.stringMatching(/^run 8002: /)]);
  });

  it.each<[string, Partial<WeightsSource>]>([
    ["run ID", { runId: "1" }],
    ["head SHA", { headSha: "f".repeat(40) }],
    ["attempt", { runAttempt: 2 }],
    ["event", { event: "pull_request" }],
    ["ref", { ref: "refs/heads/feature" }],
    ["workflow", { workflowRef: `${REPO}/.github/workflows/x.yml@refs/heads/main` }],
    ["repository", { repository: "someone/fork" }],
  ])("skips weights that record another %s", async (_name, change) => {
    const source = run(8002);
    const archive = archiveOf(weightsText(source, { change }));
    const { client } = fakeClient([{ run: source, artifacts: [{ archive }] }, valid(run(8001))]);

    const selection = await selectWeights(client, options);

    expect(selection).toMatchObject({ mode: "runtime", sourceRunId: "8001" });
    expect(selection.skipped).toEqual([expect.stringMatching(/^run 8002: .* records a different/)]);
  });

  it(`looks at no more than the newest ${MAX_SOURCE_RUNS} runs`, async () => {
    const unusable = Array.from({ length: MAX_SOURCE_RUNS }, (_, i) => ({ run: run(8100 - i) }));
    const { client, calls } = fakeClient([...unusable, valid(run(8000))]);

    const selection = await selectWeights(client, options);

    expect(selection.mode).toBe("checked-in");
    expect(selection.skipped).toHaveLength(MAX_SOURCE_RUNS);
    expect(calls.slice(0, 2)).toEqual(["oracle", `list ${MAX_SOURCE_RUNS}`]);
    expect(calls).not.toContain("artifacts 8000");
  });

  it("falls back to the checked-in map when nothing qualifies", async () => {
    const { client } = fakeClient([]);
    expect(await selectWeights(client, options)).toEqual({
      mode: "checked-in",
      reason: `no usable weights from the nightly oracle or the newest ${MAX_SOURCE_RUNS} successful main pushes`,
      skipped: [],
    });
  });

  it.each([
    ["listing runs", { list: true }],
    ["downloading an artifact", { download: true }],
  ] as const)("falls back to the checked-in map when %s fails", async (_name, failures) => {
    const { client } = fakeClient([valid(run(8002))], failures);

    const selection = await selectWeights(client, options);

    expect(selection.mode).toBe("checked-in");
    expect([selection.reason, ...selection.skipped]).toContainEqual(
      expect.stringContaining("Actions API: "),
    );
  });

  it("uses exactly a pinned source", async () => {
    const pinned = run(7000);
    const { client, calls } = fakeClient([valid(run(8002)), valid(pinned)]);

    const selection = await selectWeights(client, { ...options, pinnedRunId: "7000" });

    expect(selection).toMatchObject({ mode: "runtime", sourceRunId: "7000" });
    expect(calls).not.toContain(`list ${MAX_SOURCE_RUNS}`);
  });

  it.each<[string, string, Published[]]>([
    ["a value that is not a run ID", "70x", []],
    ["a run the API cannot find", "7000", []],
    ["a run that does not qualify", "7000", [valid(run(7000, { head_branch: "feature" }))]],
    ["a run without weights", "7000", [{ run: run(7000) }]],
    ["the current run", CURRENT, [valid(run(Number(CURRENT)))]],
  ])("refuses a pinned source that is %s", async (_name, pinnedRunId, published) => {
    const { client } = fakeClient(published);
    const selection = selectWeights(client, { ...options, pinnedRunId });
    await expect(selection).rejects.toThrow(SelectionRefusal);
  });

  it("refuses a pinned source when the download fails", async () => {
    const { client } = fakeClient([valid(run(7000))], { download: true });
    await expect(selectWeights(client, { ...options, pinnedRunId: "7000" })).rejects.toThrow(
      SelectionRefusal,
    );
  });
});

const PR_CREATED_AT = "2026-11-30T17:18:27Z";
const prOptions = { ...options, pullRequestCreatedAt: PR_CREATED_AT };
const WORKFLOW_ID = 369837552;

function mainPush(id: number, createdAt: string, completedAt: string): WorkflowRun {
  return run(id, {
    workflow_id: WORKFLOW_ID,
    created_at: createdAt,
    run_started_at: createdAt,
    updated_at: completedAt,
    repository: { id: REPOSITORY_ID, full_name: REPO },
    head_repository: { id: REPOSITORY_ID, full_name: REPO },
  });
}

const original = mainPush(8002, "2026-11-29T14:14:30Z", "2026-11-29T14:30:52Z");
const older = mainPush(8001, "2026-11-28T14:00:00Z", "2026-11-28T14:20:00Z");
const later = mainPush(8004, "2026-11-30T17:38:08Z", "2026-11-30T17:54:30Z");

function originalArtifact(source: WorkflowRun, archive = archiveOf(weightsText(source))) {
  return {
    id: 10_000 + source.id,
    name: "server-shard-weights-a1",
    archive,
    size_in_bytes: archive.byteLength,
    digest: `sha256:${sha256(archive)}`,
    expired: false,
    created_at: source.updated_at!,
    expires_at: "2026-12-29T14:30:23Z",
    workflow_run: {
      id: source.id,
      head_sha: source.head_sha,
      head_branch: "main",
      repository_id: REPOSITORY_ID,
      head_repository_id: REPOSITORY_ID,
    },
  };
}

describe("PR creation anchor", () => {
  const rest = restActionsClient({
    apiUrl: "https://api.github.test",
    repository: REPO,
    token: "test",
  });

  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-30T18:00:00Z"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses the newest original success by PR creation even after newer pushes and completions", async () => {
    const finishedLater = mainPush(8003, "2026-11-30T17:04:11Z", "2026-11-30T17:38:20Z");
    const { client, calls } = fakeClient([
      valid(later),
      { run: older, artifacts: [originalArtifact(older)] },
      { run: original, artifacts: [originalArtifact(original)] },
      { run: finishedLater, artifacts: [originalArtifact(finishedLater)] },
    ]);

    const selection = await selectWeights(client, prOptions);

    expect(selection).toMatchObject({
      mode: "runtime",
      reason: "PR creation anchor: using server-shard-weights-a1 from run 8002",
      sourceRunId: "8002",
      digest: weightsDigest(weightsText(original)),
      skipped: [],
    });
    expect(calls).toEqual([
      "oracle",
      "history 2026-11-23T17:18:27Z..2026-11-30T17:18:27Z",
      "attempt 1 of 8003",
      "attempt 1 of 8002",
      "artifacts 8002",
      "download 18002",
    ]);
  });

  it("uses attempt 1 and its exact artifact after a later attempt fails", async () => {
    const rerun = {
      ...original,
      run_attempt: 2,
      conclusion: "failure",
      updated_at: later.updated_at,
    };
    const { archive, ...artifact } = originalArtifact(original);
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ workflow_runs: [] }))
      .mockResolvedValueOnce(Response.json({ total_count: 1, workflow_runs: [rerun] }))
      .mockResolvedValueOnce(Response.json(original))
      .mockResolvedValueOnce(Response.json({ total_count: 1, artifacts: [artifact] }))
      .mockResolvedValueOnce(new Response(Buffer.from(archive)));
    const selection = await selectWeights(rest, prOptions);

    expect(selection).toMatchObject({
      mode: "runtime",
      sourceRunId: "8002",
      artifactName: "server-shard-weights-a1",
      digest: weightsDigest(weightsText(original)),
    });
    const [oracle, list, attempt, artifacts, download] = fetch.mock.calls.map(
      ([url]) => new URL(String(url)),
    );
    expect(oracle?.pathname).toBe(`/repos/${REPO}/actions/workflows/jones-nightly-oracle.yml/runs`);
    expect(Object.fromEntries(oracle!.searchParams)).toEqual({
      branch: "main",
      status: "success",
      per_page: "5",
    });
    expect(list?.pathname).toBe(`/repos/${REPO}/actions/workflows/ci.yml/runs`);
    expect(Object.fromEntries(list!.searchParams)).toMatchObject({
      created: "2026-11-23T17:18:27Z..2026-11-30T17:18:27Z",
      branch: "main",
      event: "push",
      per_page: "100",
    });
    expect(list?.searchParams.has("status")).toBe(false);
    expect(attempt?.pathname).toBe(`/repos/${REPO}/actions/runs/8002/attempts/1`);
    expect(artifacts?.pathname).toBe(`/repos/${REPO}/actions/runs/8002/artifacts`);
    expect(Object.fromEntries(artifacts!.searchParams)).toEqual({
      name: "server-shard-weights-a1",
      per_page: "2",
    });
    expect(download?.pathname).toBe(`/repos/${REPO}/actions/artifacts/${artifact.id}/zip`);
  });

  it.each<[string, PublishedArtifact]>([
    ["expired", { expired: true }],
    ["created after the original attempt completed", { created_at: "2026-11-30T17:10:00Z" }],
    [
      "bound to a different head repository",
      { workflow_run: { ...originalArtifact(original).workflow_run, head_repository_id: 42 } },
    ],
    ["bad archive digest", { digest: `sha256:${"0".repeat(64)}` }],
    ["bad archive size", { size_in_bytes: 1 }],
    ["invalid envelope", originalArtifact(original, archiveOf('{"schema":"x"}\n'))],
    ["unreadable archive", { archive: undefined }],
  ])("uses ordinary newest-good selection when the anchor is %s", async (_name, overrides) => {
    const { client, calls } = fakeClient([
      valid(later),
      { run: original, artifacts: [{ ...originalArtifact(original), ...overrides }] },
      { run: older, artifacts: [originalArtifact(older)] },
    ]);

    const selection = await selectWeights(client, prOptions);

    expect(selection).toMatchObject({ mode: "runtime", sourceRunId: "8004" });
    expect(selection.skipped).toEqual([
      expect.stringMatching(/^PR creation anchor: run 8002, attempt 1:/),
    ]);
    expect(calls).not.toContain("attempt 1 of 8001");
    expect(calls.filter((call) => call === "artifacts 8002")).toHaveLength(1);
  });

  it("falls back when the original attempt endpoint cannot prove the source", async () => {
    const { client } = fakeClient([valid(later), valid(original)], { originalAttempt: true });
    const selection = await selectWeights(client, prOptions);
    expect(selection).toMatchObject({
      mode: "runtime",
      sourceRunId: "8004",
      skipped: [expect.stringContaining("original attempt returned 404")],
    });
  });

  it("bounds original-attempt probes when recent pushes were still pending", async () => {
    const pending = Array.from({ length: 8 }, (_, i) => {
      const time = `2026-11-30T17:0${i}:00Z`;
      return {
        run: { ...mainPush(8100 + i, time, time), status: "queued", conclusion: null },
      };
    });
    const { client, calls } = fakeClient([
      valid(later),
      ...pending,
      { run: original, artifacts: [originalArtifact(original)] },
    ]);

    expect(await selectWeights(client, prOptions)).toMatchObject({
      mode: "runtime",
      sourceRunId: "8004",
      skipped: [expect.stringContaining("within the lookup limits")],
    });
    expect(calls.filter((call) => call.startsWith("attempt 1 of"))).toHaveLength(8);
    expect(calls).not.toContain("attempt 1 of 8002");
  });

  const history = Array.from({ length: 154 }, (_, i) => ({ ...older, id: 8100 + i }));
  const fullPage = history.slice(0, 100);
  const page = (total_count: number, workflow_runs: WorkflowRun[]) => ({
    total_count,
    workflow_runs,
  });

  it("finds the newest original success across all 155 runs in a busy week", async () => {
    const { archive, ...artifact } = originalArtifact(original);
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected request"))
      .mockResolvedValueOnce(Response.json(page(0, [])))
      .mockResolvedValueOnce(Response.json(page(155, fullPage)))
      .mockResolvedValueOnce(Response.json(page(155, [...history.slice(100), original])))
      .mockResolvedValueOnce(Response.json(original))
      .mockResolvedValueOnce(Response.json({ total_count: 1, artifacts: [artifact] }))
      .mockResolvedValueOnce(new Response(Buffer.from(archive)));

    expect(await selectWeights(rest, prOptions)).toMatchObject({
      mode: "runtime",
      sourceRunId: "8002",
      digest: weightsDigest(weightsText(original)),
      skipped: [],
    });
    const [, first, second] = fetch.mock.calls;
    const next = new URL(String(first![0]));
    next.searchParams.set("page", "2");
    expect(second![0]).toBe(next.href);
    expect(first![1]?.signal).toBeInstanceOf(AbortSignal);
    expect(second![1]?.signal).toBe(first![1]?.signal);
  });

  it.each([
    ["a partial first page", [page(101, [original])], "incomplete"],
    ["an over-budget window", [page(501, fullPage)], "incomplete"],
    ["a short final page", [page(102, fullPage), page(102, [original])], "incomplete"],
    ["a changed total", [page(102, fullPage), page(101, [original])], "incomplete"],
    ["a duplicate run", [page(101, fullPage), page(101, fullPage.slice(0, 1))], "duplicate"],
  ] as const)("falls back without probing an anchor for %s", async (_, pages, reason) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"));
    fetch.mockResolvedValueOnce(Response.json(page(0, [])));
    for (const response of pages) fetch.mockResolvedValueOnce(Response.json(response));
    fetch.mockResolvedValueOnce(Response.json(page(0, [])));

    expect(await selectWeights(rest, prOptions)).toMatchObject({
      mode: "checked-in",
      skipped: [expect.stringContaining(`${reason} main runs`)],
    });
    expect(fetch).toHaveBeenCalledTimes(pages.length + 2);
    expect(String(fetch.mock.calls.at(-1)?.[0])).toContain("status=success");
  });

  it("rejects an ambiguous original artifact instead of retrying it through newest-good selection", async () => {
    const { client } = fakeClient([
      { run: original, artifacts: [originalArtifact(original), originalArtifact(original)] },
    ]);

    expect(await selectWeights(client, prOptions)).toMatchObject({
      mode: "checked-in",
      skipped: [expect.stringContaining("no unique weights artifact")],
    });
  });

  it.each([undefined, "", "2026-02-30T17:18:27Z", "2026-12-01T00:00:00Z"])(
    "uses ordinary selection without a valid enabled cutoff (%s)",
    async (pullRequestCreatedAt) => {
      const { client, calls } = fakeClient([valid(later), valid(original)]);
      const selection = await selectWeights(client, { ...options, pullRequestCreatedAt });
      expect(selection).toMatchObject({ mode: "runtime", sourceRunId: "8004" });
      expect(calls.slice(0, 2)).toEqual(["oracle", `list ${MAX_SOURCE_RUNS}`]);
    },
  );

  it("still refuses an unusable explicit pin without checking PR history", async () => {
    const { client, calls } = fakeClient([valid(original)]);
    await expect(selectWeights(client, { ...prOptions, pinnedRunId: "7000" })).rejects.toThrow(
      SelectionRefusal,
    );
    expect(calls).toEqual(["get 7000"]);
  });
});

/** Reads step outputs the way the runner does: `name=value` or `name<<delimiter` blocks. */
function readOutputs(text: string): Record<string, string> {
  const outputs: Record<string, string> = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === "") continue;
    const block = /^([a-z_]+)<<(.+)$/.exec(line);
    if (!block) {
      const [name, ...value] = line.split("=");
      outputs[name!] = value.join("=");
      continue;
    }
    const end = lines.indexOf(block[2]!, i + 1);
    outputs[block[1]!] = lines.slice(i + 1, end).join("\n");
    i = end;
  }
  return outputs;
}

describe("formatOutputs", () => {
  const text = weightsText(run(8002));
  const runtime: Extract<Selection, { mode: "runtime" }> = {
    mode: "runtime",
    reason: "using server-shard-weights-a1 from run 8002",
    skipped: [],
    sourceRunId: "8002",
    created: Date.parse(PR_CREATED_AT),
    artifactName: "server-shard-weights-a1",
    text,
    digest: weightsDigest(text),
  };

  it("hands the shards one digest-checked map and the shard list", () => {
    const outputs = readOutputs(formatOutputs(runtime, 6));

    expect(outputs).toMatchObject({
      mode: "runtime",
      source_run_id: "8002",
      digest: weightsDigest(text),
      shard_count: "6",
      shards: "[1,2,3,4,5,6]",
    });
    // The shard step restores the final newline before checking the digest.
    expect(weightsDigest(`${outputs.weights}\n`)).toBe(outputs.digest);
  });

  it("chooses another delimiter when one appears in the value", () => {
    const hostile = { ...runtime, text: `${text}JONES_WEIGHTS_clash\n` };
    const values = ["clash", "safe"];

    const output = formatOutputs(hostile, 6, () => values.shift()!);

    expect(output).toContain("weights<<JONES_WEIGHTS_safe\n");
    expect(readOutputs(output).weights).toBe(hostile.text.slice(0, -1));
  });

  it("keeps the checked-in map and lists eight shards when asked", () => {
    const outputs = readOutputs(
      formatOutputs({ mode: "checked-in", reason: "a\nb", skipped: [] }, 8),
    );

    expect(outputs).toEqual({
      mode: "checked-in",
      reason: "a b",
      source_run_id: "",
      digest: "",
      shard_count: "8",
      shards: "[1,2,3,4,5,6,7,8]",
      weights: "",
    });
  });

  it("summarizes the choice and every skipped source", () => {
    const skipped = ["run 8003: it was a pull_request run"];
    const summary = formatSummary({ ...runtime, skipped }, 6);

    expect(summary).toContain("Mode: `runtime`");
    expect(summary).toContain(weightsDigest(text));
    expect(summary).toContain("- run 8003: it was a pull_request run");
  });
});

describe("parseShardCount", () => {
  it.each([
    [undefined, 8],
    ["", 8],
    ["6", 6],
    ["7", 7],
    ["8", 8],
    ["9", 9],
  ])("reads %s as %i shards", (input, count) => {
    expect(parseShardCount(input)).toBe(count);
  });

  it.each(["1", "5", "10", "six"])("rejects %s", (input) => {
    expect(() => parseShardCount(input)).toThrow();
  });
});

describe("readSingleZipEntry", () => {
  const read = (archive: Uint8Array, maxBytes = 1000) =>
    readSingleZipEntry(archive, { name: WEIGHTS_FILE_NAME, maxBytes });

  it.each([0, 8] as const)("reads a single entry stored with method %i", (method) => {
    expect(read(zip([{ name: WEIGHTS_FILE_NAME, content: "{}\n", method }]))).toBe("{}\n");
  });

  it("rejects an archive with more than one file", () => {
    const archive = zip([
      { name: WEIGHTS_FILE_NAME, content: "{}\n" },
      { name: "extra.json", content: "{}\n" },
    ]);
    expect(() => read(archive)).toThrow(/exactly one file/);
  });

  it("rejects an entry with another name", () => {
    expect(() => read(zip([{ name: "other.json", content: "{}\n" }]))).toThrow(/expected/);
  });

  it("rejects an entry over the size limit", () => {
    expect(() => read(zip([{ name: WEIGHTS_FILE_NAME, content: "x".repeat(1001) }]))).toThrow(
      /size limit/,
    );
  });

  it("rejects an entry whose CRC does not match", () => {
    const archive = Buffer.from(zip([{ name: WEIGHTS_FILE_NAME, content: "{}\n", method: 0 }]));
    archive[30 + WEIGHTS_FILE_NAME.length] = "[".charCodeAt(0);
    expect(() => read(archive)).toThrow(/CRC/);
  });

  it("rejects bytes that are not a zip archive", () => {
    expect(() => read(Buffer.from("not a zip archive at all"))).toThrow(/end of central directory/);
  });
});
