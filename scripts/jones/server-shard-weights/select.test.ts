// @effect-diagnostics nodeBuiltinImport:off - Fixtures hash the committed map and build in-memory zip archives.
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  manifestDigest,
  serializeWeightsEnvelope,
  sha256,
  weightsDigest,
  type WeightsSource,
} from "./envelope.ts";
import { loadFixedWeights, parseFixedWeights } from "./fixed.ts";
import {
  MAX_TRANSPORT_BYTES,
  SelectionRefusal,
  WEIGHTS_FILE_NAME,
  formatOutputs,
  formatSummary,
  parseShardCount,
  readSingleZipEntry,
  restActionsClient,
  selectPinnedWeights,
  selectWeights,
  type ActionsClient,
  type RunArtifact,
  type Selection,
  type WorkflowRun,
} from "./select.ts";

const REPO = "Jones-Systems/Jones-Code";
const CURRENT = "9000";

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
    repository: { id: 1394424242, full_name: REPO },
    head_repository: { id: 1394424242, full_name: REPO },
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
      workflowRef: `${REPO}/.github/workflows/ci.yml@refs/heads/main`,
      runId: String(source.id),
      runAttempt: attempt,
      event: "push",
      ref: "refs/heads/main",
      headSha: source.head_sha,
      shardCount: 6,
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
  artifacts?: PublishedArtifact[];
}

/** An Actions API whose runs, artifacts and archives come from `published`. */
function fakeClient(published: Published[], failures: { download?: boolean } = {}) {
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
          ...(archive && { digest: `sha256:${sha256(archive)}` }),
          workflow_run: { id: run.id, head_sha: run.head_sha },
          ...artifact,
        } satisfies RunArtifact;
      }),
    ]),
  );
  const client: ActionsClient = {
    getRun: async (runId) => {
      calls.push(`get ${runId}`);
      const found = published.find(({ run }) => String(run.id) === runId);
      if (!found) throw new Error(`/actions/runs/${runId} returned 404`);
      return found.run;
    },
    listArtifacts: async (runId, name) => {
      calls.push(`artifacts ${runId} ${name}`);
      return (artifactsByRun.get(Number(runId)) ?? []).filter((artifact) => artifact.name === name);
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

describe("unpinned selection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["main push", { GITHUB_EVENT_NAME: "push" }],
    ["pull request", { GITHUB_EVENT_NAME: "pull_request" }],
    ["cache-eligible pull request", { PR_WEIGHTS_CREATED_AT: "2026-11-30T17:18:27Z" }],
    [
      "same-commit rerun",
      { GITHUB_RUN_ATTEMPT: "2", PR_WEIGHTS_CREATED_AT: "2026-11-30T17:18:27Z" },
    ],
  ] as const)(
    "uses the committed map for a %s even with a newer main artifact",
    async (_name, env) => {
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(Response.json({ total_count: 1, workflow_runs: [run(8002)] }));
      const selection = await selectWeights({ ...env, GH_TOKEN: "unused" });
      const bytes = NodeFS.readFileSync(new URL("fixed-weights.json", import.meta.url));
      expect(selection).toMatchObject({ mode: "checked-in", digest: sha256(bytes) });
      expect(formatSummary(selection, 8)).toContain(sha256(bytes));
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("rejects a missing fixed map", () => {
    expect(() => loadFixedWeights(new URL("missing-weights.json", import.meta.url))).toThrow();
  });

  it.each(["fileCount", "manifestDigest", "weightsDigest", "weights"])(
    "rejects a fixed map with changed %s",
    (field) => {
      const text = NodeFS.readFileSync(new URL("fixed-weights.json", import.meta.url), "utf8");
      const map = { ...JSON.parse(text), [field]: field === "weights" ? {} : 0 };
      expect(() => parseFixedWeights(`${JSON.stringify(map, null, 2)}\n`)).toThrow();
    },
  );
});

describe("explicit pins", () => {
  afterEach(() => {
    vi.restoreAllMocks();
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

    await expect(selectPinnedWeights(client, "8002", options)).rejects.toThrow(SelectionRefusal);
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
  ])("refuses %s", async (_name, overrides) => {
    const disqualifiedRun = run(8002, overrides);
    const { client } = fakeClient([valid(disqualifiedRun), valid(run(8001))]);
    await expect(selectPinnedWeights(client, String(disqualifiedRun.id), options)).rejects.toThrow(
      SelectionRefusal,
    );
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
      "an artifact from another head repository",
      (source) => ({
        run: source,
        artifacts: [{ ...artifactOf(source), workflow_run: { head_repository_id: 1 } }],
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
      "duplicate artifacts",
      (source) => ({ run: source, artifacts: [artifactOf(source), artifactOf(source)] }),
    ],
    [
      "an archive with a bad digest",
      (source) => ({
        run: source,
        artifacts: [{ ...artifactOf(source), digest: `sha256:${"0".repeat(64)}` }],
      }),
    ],
    [
      "an archive with a bad size",
      (source) => ({ run: source, artifacts: [{ ...artifactOf(source), size_in_bytes: 1 }] }),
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
  ])("refuses a run with %s", async (_name, publish) => {
    const { client } = fakeClient([publish(run(8002)), valid(run(8001))]);

    await expect(selectPinnedWeights(client, "8002", options)).rejects.toThrow(SelectionRefusal);
  });

  it.each<[string, Partial<WeightsSource>]>([
    ["run ID", { runId: "1" }],
    ["head SHA", { headSha: "f".repeat(40) }],
    ["attempt", { runAttempt: 2 }],
    ["event", { event: "pull_request" }],
    ["ref", { ref: "refs/heads/feature" }],
    ["workflow", { workflowRef: `${REPO}/.github/workflows/x.yml@refs/heads/main` }],
    ["repository", { repository: "someone/fork" }],
  ])("refuses weights that record another %s", async (_name, change) => {
    const source = run(8002);
    const archive = archiveOf(weightsText(source, { change }));
    const { client } = fakeClient([{ run: source, artifacts: [{ archive }] }, valid(run(8001))]);

    await expect(selectPinnedWeights(client, "8002", options)).rejects.toThrow(
      /records a different/,
    );
  });

  it("uses exactly a pinned source", async () => {
    const pinned = run(7000);
    const { client, calls } = fakeClient([valid(run(8002)), valid(pinned)]);

    const selection = await selectPinnedWeights(client, "7000", options);

    expect(selection).toMatchObject({ mode: "runtime", sourceRunId: "7000" });
    expect(calls).toEqual(["get 7000", "artifacts 7000 server-shard-weights-a1", "download 2"]);
  });

  it("uses the exact successful attempt and downloads without forwarding API credentials", async () => {
    const pinned = run(8002, { run_attempt: 2 });
    const text = weightsText(pinned, { attempt: 2 });
    const archive = archiveOf(text);
    const name = "server-shard-weights-a2";
    const url = "https://artifacts.example.test/weights";
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json(pinned))
      .mockResolvedValueOnce(
        Response.json({
          total_count: 1,
          artifacts: [
            {
              id: 77,
              name,
              size_in_bytes: archive.byteLength,
              expired: false,
              digest: `sha256:${sha256(archive)}`,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(Response.redirect(url))
      .mockResolvedValueOnce(new Response(Buffer.from(archive)));
    const client = restActionsClient({
      apiUrl: "https://api.github.test",
      repository: REPO,
      token: "test",
    });
    expect(await selectPinnedWeights(client, "8002", options)).toMatchObject({
      mode: "runtime",
      artifactName: name,
      digest: weightsDigest(text),
    });
    expect(fetch.mock.calls.map(([input]) => String(input))).toEqual([
      `https://api.github.test/repos/${REPO}/actions/runs/8002`,
      `https://api.github.test/repos/${REPO}/actions/runs/8002/artifacts?name=${name}&per_page=2`,
      `https://api.github.test/repos/${REPO}/actions/artifacts/77/zip`,
      url,
    ]);
    expect(fetch.mock.calls[3]?.[1]?.headers).toBeUndefined();
  });

  it.each<[string, string, Published[]]>([
    ["a value that is not a run ID", "70x", []],
    ["a run the API cannot find", "7000", []],
    ["a run that does not qualify", "7000", [valid(run(7000, { head_branch: "feature" }))]],
    ["a run without weights", "7000", [{ run: run(7000) }]],
    ["the current run", CURRENT, [valid(run(Number(CURRENT)))]],
  ])("refuses a pinned source that is %s", async (_name, pinnedRunId, published) => {
    const { client } = fakeClient(published);
    const selection = selectPinnedWeights(client, pinnedRunId, options);
    await expect(selection).rejects.toThrow(SelectionRefusal);
  });

  it("refuses a pinned source when the download fails", async () => {
    const { client } = fakeClient([valid(run(7000))], { download: true });
    await expect(selectPinnedWeights(client, "7000", options)).rejects.toThrow(SelectionRefusal);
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
    sourceRunId: "8002",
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
      formatOutputs({ mode: "checked-in", reason: "a\nb", digest: "a".repeat(64) }, 8),
    );

    expect(outputs).toEqual({
      mode: "checked-in",
      reason: "a b",
      source_run_id: "",
      digest: "a".repeat(64),
      shard_count: "8",
      shards: "[1,2,3,4,5,6,7,8]",
      weights: "",
    });
  });

  it("summarizes the pinned run and digest", () => {
    const summary = formatSummary(runtime, 6);

    expect(summary).toContain("Mode: `runtime`");
    expect(summary).toContain(weightsDigest(text));
    expect(summary).toContain("- Source run: 8002");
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
