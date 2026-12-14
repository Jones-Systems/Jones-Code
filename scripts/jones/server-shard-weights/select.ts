// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-date -- CI runs this picker from a sparse checkout without installing dependencies.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";

import {
  MAX_WEIGHTS_BYTES,
  RUN_ID_PATTERN,
  SHA_PATTERN,
  parseWeightsEnvelope,
  sha256,
  weightsDigest,
  type WeightsSource,
} from "./envelope.ts";

export const WORKFLOW_PATH = ".github/workflows/ci.yml";
export const SOURCE_BRANCH = "main";
export const DEFAULT_SHARD_COUNT = 8;
const ALLOWED_SHARD_COUNTS = [6, 7, 8, 9];
/** How many of the newest successful main pushes to look through. */
export const MAX_SOURCE_RUNS = 20;
const CANONICAL_REPOSITORY = "Jones-Systems/Jones-Code";
const PR_SOURCE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const PR_SOURCE_PAGE_SIZE = 100;
const MAX_PR_SOURCE_PAGES = 5;
const MAX_PR_ATTEMPT_PROBES = 8;
const PR_LOOKUP_TIMEOUT_MS = 20_000;
const PR_WEIGHTS_ARTIFACT_NAME = "server-shard-weights-a1";
const PR_SOURCE_PATHS = new Set([
  WORKFLOW_PATH,
  `${WORKFLOW_PATH}@${SOURCE_BRANCH}`,
  `${WORKFLOW_PATH}@refs/heads/${SOURCE_BRANCH}`,
]);
const ACTIVE_STATUSES = new Set(["queued", "requested", "waiting", "pending", "in_progress"]);
const UNSUCCESSFUL_CONCLUSIONS = new Set([
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "startup_failure",
  "timed_out",
]);
/** The combined weights file inside each `server-shard-weights-a<attempt>` artifact. */
export const WEIGHTS_FILE_NAME = "server-shard-weights.json";
const WEIGHTS_ARTIFACT_PATTERN = /^server-shard-weights-a([1-9][0-9]{0,3})$/;
/**
 * Shards receive the weights through an environment variable, and Linux caps a
 * single one at 128 KiB. About 600 files take roughly 40 KB.
 */
export const MAX_TRANSPORT_BYTES = 120_000;

/** The fields of a workflow run this picker relies on, as the REST API returns them. */
export interface WorkflowRun {
  id: number;
  run_attempt?: number;
  workflow_id?: number;
  created_at?: string;
  run_started_at?: string;
  updated_at?: string;
  event: string;
  head_branch: string | null;
  head_sha: string;
  path: string;
  status: string | null;
  conclusion: string | null;
  repository: { id?: number; full_name: string };
  head_repository: { id?: number; full_name: string } | null;
}

export interface RunArtifact {
  id: number;
  name: string;
  size_in_bytes: number;
  expired: boolean;
  created_at?: string;
  expires_at?: string;
  digest?: string;
  workflow_run?: {
    id?: number;
    head_sha?: string;
    head_branch?: string;
    repository_id?: number;
    head_repository_id?: number;
  } | null;
}

/** The Actions API calls the picker makes. Every method throws when the request fails. */
export interface ActionsClient {
  /** Without a creation range, lists this workflow's newest successful source-branch pushes. */
  listSourceRuns(
    limit: number,
    range?: { created: string; signal: AbortSignal },
  ): Promise<WorkflowRun[]>;
  getRun(runId: string): Promise<WorkflowRun>;
  getOriginalAttempt(runId: string, signal: AbortSignal): Promise<WorkflowRun>;
  listArtifacts(
    runId: string,
    filter?: { name: string; signal: AbortSignal },
  ): Promise<RunArtifact[]>;
  /** The artifact's zip archive, at most `maxBytes` long. */
  downloadArtifact(artifactId: number, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>;
}

export type Selection =
  | { mode: "checked-in"; reason: string; skipped: string[] }
  | {
      mode: "runtime";
      reason: string;
      skipped: string[];
      sourceRunId: string;
      artifactName: string;
      text: string;
      digest: string;
    };

/** A pinned source that cannot be used. The run must fail rather than switch weights. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- Plain Node CLI error matched with instanceof; this module has no Effect failure channel.
export class SelectionRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SelectionRefusal";
  }
}

type Candidate = { ok: true; artifactName: string; text: string } | { ok: false; reason: string };
type SelectionOptions = {
  repository: string;
  currentRunId: string;
  pinnedRunId?: string | undefined;
  pullRequestCreatedAt?: string | undefined;
};

function sourceIdentityProblem(
  run: WorkflowRun,
  { repository, currentRunId }: SelectionOptions,
): string | undefined {
  if (String(run.id) === currentRunId) return "it is the current run";
  if (run.repository.full_name !== repository) return "it ran in another repository";
  if (run.head_repository?.full_name !== repository) return "its head is from another repository";
  if (run.path !== WORKFLOW_PATH && !run.path.startsWith(`${WORKFLOW_PATH}@`)) {
    return `it ran ${run.path}`;
  }
  if (run.event !== "push") return `it was a ${run.event} run`;
  if (run.head_branch !== SOURCE_BRANCH) return `it ran on ${run.head_branch ?? "no branch"}`;
  return undefined;
}

/** Why a run cannot be a source, or undefined when it can. */
export function disqualify(run: WorkflowRun, options: SelectionOptions): string | undefined {
  const problem = sourceIdentityProblem(run, options);
  if (problem !== undefined) return problem;
  if (run.status !== "completed" || run.conclusion !== "success") {
    return `it ended ${run.conclusion ?? run.status ?? "unknown"}`;
  }
  return undefined;
}

function invalid(message: string): never {
  throw new Error(`Invalid weights archive: ${message}`);
}

/**
 * Reads the single file of a zip archive. Accepts only an unencrypted stored or
 * deflated entry with the expected name, and checks its size and CRC-32.
 */
export function readSingleZipEntry(
  archive: Uint8Array,
  { name, maxBytes }: { name: string; maxBytes: number },
): string {
  const bytes = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  // The end record is the last 22 bytes, before a comment of at most 64 KiB.
  const earliest = Math.max(0, bytes.length - 22 - 0xffff);
  let end = -1;
  for (let offset = bytes.length - 22; offset >= earliest; offset--) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) {
      end = offset;
      break;
    }
  }
  if (end < 0) invalid("no end of central directory");
  if (bytes.readUInt16LE(end + 10) !== 1) invalid("expected exactly one file");
  const central = bytes.readUInt32LE(end + 16);
  if (central + 46 > bytes.length || bytes.readUInt32LE(central) !== 0x02014b50) {
    invalid("bad central directory");
  }
  const flags = bytes.readUInt16LE(central + 8);
  const method = bytes.readUInt16LE(central + 10);
  const crc = bytes.readUInt32LE(central + 16);
  const compressedSize = bytes.readUInt32LE(central + 20);
  const size = bytes.readUInt32LE(central + 24);
  const nameLength = bytes.readUInt16LE(central + 28);
  const local = bytes.readUInt32LE(central + 42);
  if (flags & 1) invalid("encrypted entry");
  if (bytes.toString("utf8", central + 46, central + 46 + nameLength) !== name) {
    invalid(`expected ${name}`);
  }
  if (size > maxBytes || compressedSize > bytes.length) invalid("entry exceeds the size limit");
  if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) {
    invalid("bad local header");
  }
  const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
  if (start + compressedSize > bytes.length) invalid("truncated entry");
  const stored = bytes.subarray(start, start + compressedSize);
  let data: Buffer;
  if (method === 0) data = stored;
  else if (method === 8) data = NodeZlib.inflateRawSync(stored, { maxOutputLength: maxBytes });
  else return invalid(`unsupported compression method ${method}`);
  if (data.length !== size || NodeZlib.crc32(data) !== crc) {
    invalid("entry does not match its size and CRC");
  }
  return data.toString("utf8");
}

async function candidate(
  client: ActionsClient,
  run: WorkflowRun,
  repository: string,
): Promise<Candidate> {
  const artifacts = (await client.listArtifacts(String(run.id)))
    .map((artifact) => ({
      artifact,
      attempt: Number(WEIGHTS_ARTIFACT_PATTERN.exec(artifact.name)?.[1]),
    }))
    .filter(
      ({ artifact, attempt }) =>
        Number.isSafeInteger(attempt) &&
        attempt === run.run_attempt &&
        !artifact.expired &&
        (artifact.workflow_run?.id === undefined || artifact.workflow_run.id === run.id),
    )
    .toSorted((a, b) => b.attempt - a.attempt);
  const newest = artifacts[0];
  if (newest === undefined) return { ok: false, reason: "it has no unexpired combined weights" };
  const { artifact } = newest;
  if (artifact.size_in_bytes > MAX_WEIGHTS_BYTES) {
    return { ok: false, reason: `${artifact.name} is too large` };
  }
  // A failed download is an API problem; a bad archive or file only rules out this run.
  const archive = await client.downloadArtifact(artifact.id, MAX_WEIGHTS_BYTES);
  return inspectCandidate(archive, artifact.name, run, repository);
}

function inspectCandidate(
  archive: Uint8Array,
  artifactName: string,
  run: WorkflowRun,
  repository: string,
): Candidate {
  let text: string;
  let source: WeightsSource;
  try {
    text = readSingleZipEntry(archive, { name: WEIGHTS_FILE_NAME, maxBytes: MAX_WEIGHTS_BYTES });
    ({ source } = parseWeightsEnvelope(text));
  } catch (error) {
    return { ok: false, reason: describe(error) };
  }
  const mismatch = [
    source.repository === repository ? undefined : "repository",
    source.workflowRef === `${repository}/${WORKFLOW_PATH}@refs/heads/${SOURCE_BRANCH}`
      ? undefined
      : "workflow",
    source.runId === String(run.id) ? undefined : "run ID",
    source.runAttempt === run.run_attempt ? undefined : "attempt",
    source.headSha === run.head_sha ? undefined : "head SHA",
    source.event === "push" ? undefined : "event",
    source.ref === `refs/heads/${SOURCE_BRANCH}` ? undefined : "ref",
  ].filter((field) => field !== undefined);
  if (mismatch.length > 0) {
    return { ok: false, reason: `${artifactName} records a different ${mismatch.join(", ")}` };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_TRANSPORT_BYTES) {
    return { ok: false, reason: `${artifactName} is too large to hand to the shards` };
  }
  return { ok: true, artifactName, text };
}

function githubTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value.replace("Z", ".000Z")
    ? time
    : undefined;
}

function positiveId(value: number | undefined): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

type PrAnchor = { run: WorkflowRun; started: number; completed: number };

async function findPrAnchor(
  client: ActionsClient,
  options: SelectionOptions,
  signal: AbortSignal,
): Promise<PrAnchor> {
  const cutoff = githubTimestamp(options.pullRequestCreatedAt);
  if (cutoff === undefined || cutoff < PR_SOURCE_WINDOW_MS || cutoff > Date.now()) {
    throw new Error("invalid pull request creation time");
  }
  const start = cutoff - PR_SOURCE_WINDOW_MS;
  const created = `${new Date(start).toISOString().replace(".000Z", "Z")}..${options.pullRequestCreatedAt}`;
  // Require a complete window so the choice does not depend on server page ordering.
  const runs = await client.listSourceRuns(PR_SOURCE_PAGE_SIZE, { created, signal });
  const candidates = runs
    .map((run) => {
      const time = githubTimestamp(run.created_at);
      if (
        time === undefined ||
        time < start ||
        time > cutoff ||
        !positiveId(run.id) ||
        !positiveId(run.workflow_id) ||
        !positiveId(run.repository?.id) ||
        run.repository.id !== run.head_repository?.id ||
        !PR_SOURCE_PATHS.has(run.path) ||
        !SHA_PATTERN.test(run.head_sha) ||
        sourceIdentityProblem(run, options) !== undefined
      ) {
        throw new Error("invalid main run in the pull request creation window");
      }
      return { run, time };
    })
    .sort((a, b) => b.time - a.time);
  if (new Set(candidates.map(({ run }) => run.id)).size !== candidates.length) {
    throw new Error("duplicate main runs in the pull request creation window");
  }
  for (const [index, { run, time }] of candidates.slice(0, MAX_PR_ATTEMPT_PROBES).entries()) {
    const original = await client.getOriginalAttempt(String(run.id), signal);
    if (
      original.id !== run.id ||
      original.run_attempt !== 1 ||
      original.workflow_id !== run.workflow_id ||
      original.head_sha !== run.head_sha ||
      original.repository?.id !== run.repository.id ||
      original.head_repository?.id !== run.head_repository?.id ||
      !PR_SOURCE_PATHS.has(original.path) ||
      sourceIdentityProblem(original, options) !== undefined
    ) {
      throw new Error(`run ${run.id} returned a different original attempt identity`);
    }
    if (original.status !== "completed" || original.conclusion !== "success") {
      if (
        (original.status === "completed" &&
          UNSUCCESSFUL_CONCLUSIONS.has(original.conclusion ?? "")) ||
        (original.conclusion === null && ACTIVE_STATUSES.has(original.status ?? ""))
      ) {
        continue;
      }
      throw new Error(`run ${run.id} returned an invalid original attempt result`);
    }
    // The attempt endpoint retains its own updated_at across subsequent reruns.
    const started = githubTimestamp(original.run_started_at);
    const attemptCreated = githubTimestamp(original.created_at);
    const completed = githubTimestamp(original.updated_at);
    if (
      started === undefined ||
      attemptCreated === undefined ||
      completed === undefined ||
      completed < Math.max(started, attemptCreated, time)
    ) {
      throw new Error(`run ${run.id} has no reliable original attempt completion time`);
    }
    if (completed > cutoff) continue;
    if (candidates[index - 1]?.time === time || candidates[index + 1]?.time === time) {
      throw new Error("main runs share the anchor's creation time");
    }
    return { run: original, started: Math.max(started, time), completed };
  }
  throw new Error(
    "no original main attempt proved successful by pull request creation within the lookup limits",
  );
}

async function readPrAnchor(
  client: ActionsClient,
  { run, started, completed }: PrAnchor,
  repository: string,
  signal: AbortSignal,
): Promise<Candidate> {
  const [artifact, duplicate] = await client.listArtifacts(String(run.id), {
    name: PR_WEIGHTS_ARTIFACT_NAME,
    signal,
  });
  if (!artifact || duplicate || artifact.name !== PR_WEIGHTS_ARTIFACT_NAME) {
    return { ok: false, reason: "it has no unique original weights artifact" };
  }
  const created = githubTimestamp(artifact.created_at);
  const expires = githubTimestamp(artifact.expires_at);
  if (artifact.expired === true || (expires !== undefined && expires <= Date.now())) {
    return { ok: false, reason: "its original weights artifact expired" };
  }
  if (
    artifact.expired !== false ||
    expires === undefined ||
    created === undefined ||
    created < started ||
    created > completed ||
    artifact.workflow_run?.id !== run.id ||
    artifact.workflow_run.head_sha !== run.head_sha ||
    artifact.workflow_run.head_branch !== SOURCE_BRANCH ||
    artifact.workflow_run.repository_id !== run.repository.id ||
    artifact.workflow_run.head_repository_id !== run.head_repository?.id ||
    !positiveId(artifact.id) ||
    !positiveId(artifact.size_in_bytes) ||
    artifact.size_in_bytes > MAX_WEIGHTS_BYTES ||
    typeof artifact.digest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(artifact.digest)
  ) {
    return { ok: false, reason: "its original weights artifact metadata is invalid" };
  }
  const archive = await client.downloadArtifact(artifact.id, artifact.size_in_bytes, signal);
  if (
    archive.byteLength !== artifact.size_in_bytes ||
    artifact.digest !== `sha256:${sha256(archive)}`
  ) {
    return { ok: false, reason: "its original weights artifact failed size or digest validation" };
  }
  const found = inspectCandidate(archive, artifact.name, run, repository);
  if (found.ok && !found.text.endsWith("\n")) {
    return { ok: false, reason: "its original weights file is missing the final newline" };
  }
  return found;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runtime(
  run: WorkflowRun,
  found: { artifactName: string; text: string },
  skipped: string[],
  reason = `using ${found.artifactName} from run ${run.id}`,
) {
  return {
    mode: "runtime",
    reason,
    skipped,
    sourceRunId: String(run.id),
    artifactName: found.artifactName,
    text: found.text,
    digest: weightsDigest(found.text),
  } as const;
}

/**
 * Picks one weights source for the whole run. An explicit pin must qualify.
 * A supplied PR creation time prefers the original main attempt that was
 * newest and successful by then. The ordinary fallbacks are the newest usable
 * main weights and the checked-in map.
 */
export async function selectWeights(
  client: ActionsClient,
  options: SelectionOptions,
): Promise<Selection> {
  const { repository, pinnedRunId } = options;
  if (pinnedRunId) {
    if (!RUN_ID_PATTERN.test(pinnedRunId)) {
      throw new SelectionRefusal("pinned run ID is not a run ID");
    }
    let run: WorkflowRun;
    let found: Candidate;
    try {
      run = await client.getRun(pinnedRunId);
      const reason = disqualify(run, options);
      if (reason !== undefined) throw new SelectionRefusal(`pinned run ${pinnedRunId}: ${reason}`);
      found = await candidate(client, run, repository);
    } catch (error) {
      if (error instanceof SelectionRefusal) throw error;
      throw new SelectionRefusal(`pinned run ${pinnedRunId}: ${describe(error)}`);
    }
    if (!found.ok) throw new SelectionRefusal(`pinned run ${pinnedRunId}: ${found.reason}`);
    return runtime(run, found, []);
  }

  const skipped: string[] = [];
  let rejectedAnchorRunId: number | undefined;
  if (repository === CANONICAL_REPOSITORY && options.pullRequestCreatedAt) {
    try {
      const signal = AbortSignal.timeout(PR_LOOKUP_TIMEOUT_MS);
      const anchor = await findPrAnchor(client, options, signal);
      // Pick the attempt before checking artifact availability. Expiry or a
      // broken archive must never promote an older attempt to the PR anchor.
      rejectedAnchorRunId = anchor.run.id;
      const found = await readPrAnchor(client, anchor, repository, signal);
      if (!found.ok) throw new Error(found.reason);
      return runtime(
        anchor.run,
        found,
        skipped,
        `PR creation anchor: using ${found.artifactName} from run ${anchor.run.id}`,
      );
    } catch (error) {
      const source =
        rejectedAnchorRunId === undefined ? "" : ` run ${rejectedAnchorRunId}, attempt 1:`;
      skipped.push(`PR creation anchor:${source} ${describe(error)}`);
    }
  }
  try {
    const runs = (await client.listSourceRuns(MAX_SOURCE_RUNS)).slice(0, MAX_SOURCE_RUNS);
    for (const run of runs) {
      if (run.id === rejectedAnchorRunId && run.run_attempt === 1) continue;
      const reason = disqualify(run, options);
      const found = reason === undefined ? await candidate(client, run, repository) : undefined;
      if (found?.ok) return runtime(run, found, skipped);
      skipped.push(`run ${run.id}: ${reason ?? (found && !found.ok ? found.reason : "unusable")}`);
    }
  } catch (error) {
    return { mode: "checked-in", reason: `Actions API: ${describe(error)}`, skipped };
  }
  return {
    mode: "checked-in",
    reason: `no usable weights in the newest ${MAX_SOURCE_RUNS} successful ${SOURCE_BRANCH} pushes`,
    skipped,
  };
}

export function parseShardCount(input: string | undefined): number {
  if (!input) return DEFAULT_SHARD_COUNT;
  const count = Number(input);
  if (!ALLOWED_SHARD_COUNTS.includes(count)) {
    throw new Error(`server_shards must be one of ${ALLOWED_SHARD_COUNTS.join(", ")}`);
  }
  return count;
}

/**
 * Step outputs for the shards. The weights go in a multiline value whose
 * delimiter is random and never a line of the value. The value drops the file's
 * final newline, which the shards restore before checking the digest.
 */
export function formatOutputs(
  selection: Selection,
  shardCount: number,
  randomHex: () => string = () => NodeCrypto.randomBytes(16).toString("hex"),
): string {
  const oneLine = (value: string) => value.replaceAll(/[\r\n]+/g, " ");
  const lines = [
    `mode=${selection.mode}`,
    `reason=${oneLine(selection.reason)}`,
    `source_run_id=${selection.mode === "runtime" ? selection.sourceRunId : ""}`,
    `digest=${selection.mode === "runtime" ? selection.digest : ""}`,
    `shard_count=${shardCount}`,
    `shards=${JSON.stringify(Array.from({ length: shardCount }, (_, i) => i + 1))}`,
  ];
  if (selection.mode === "runtime") {
    const valueLines = selection.text.split("\n");
    let delimiter = `JONES_WEIGHTS_${randomHex()}`;
    for (let attempt = 0; valueLines.includes(delimiter); attempt++) {
      if (attempt >= 5) throw new Error("could not choose an output delimiter");
      delimiter = `JONES_WEIGHTS_${randomHex()}`;
    }
    if (!selection.text.endsWith("\n")) throw new Error("weights text must end with a newline");
    lines.push(`weights<<${delimiter}`, `${selection.text}${delimiter}`);
  } else {
    lines.push("weights=");
  }
  return `${lines.join("\n")}\n`;
}

export function formatSummary(selection: Selection, shardCount: number): string {
  const lines = [
    "### Server shard weights",
    "",
    `- Mode: \`${selection.mode}\` (${selection.reason})`,
    `- Shards: ${shardCount}`,
  ];
  if (selection.mode === "runtime") {
    lines.push(`- Source run: ${selection.sourceRunId}`, `- Digest: \`${selection.digest}\``);
  }
  if (selection.skipped.length > 0) {
    lines.push("", "Skipped sources:", ...selection.skipped.map((reason) => `- ${reason}`));
  }
  return `${lines.join("\n")}\n`;
}

/** The Actions REST API through `fetch`, authenticated with the job's token. */
export function restActionsClient({
  apiUrl,
  repository,
  token,
}: {
  apiUrl: string;
  repository: string;
  token: string;
}): ActionsClient {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const json = async <T>(path: string, signal?: AbortSignal): Promise<T> => {
    const response = await fetch(`${apiUrl}/repos/${repository}${path}`, {
      headers,
      signal: signal ?? null,
    });
    if (!response.ok) throw new Error(`${path} returned ${response.status}`);
    return (await response.json()) as T;
  };
  const bounded = async (response: Response, maxBytes: number): Promise<Uint8Array> => {
    if (!response.ok) throw new Error(`artifact download returned ${response.status}`);
    if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
      throw new Error("artifact archive exceeds the size limit");
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new Error("artifact archive exceeds the size limit");
    return bytes;
  };
  const workflowFile = WORKFLOW_PATH.split("/").at(-1);
  return {
    listSourceRuns: async (limit, range) => {
      const query = new URLSearchParams({
        branch: SOURCE_BRANCH,
        event: "push",
        exclude_pull_requests: "true",
        per_page: String(limit),
      });
      // The success filter reflects the latest attempt and can hide an original success.
      if (range) query.set("created", range.created);
      else query.set("status", "success");
      const runs: WorkflowRun[] = [];
      let total: number | undefined;
      for (let page = 1; page <= MAX_PR_SOURCE_PAGES; page++) {
        if (page > 1) query.set("page", String(page));
        const result = await json<{ total_count: number; workflow_runs: WorkflowRun[] }>(
          `/actions/workflows/${workflowFile}/runs?${query}`,
          range?.signal,
        );
        if (!range) return result.workflow_runs;
        // A shifting count or a short page can hide a newer eligible push.
        total ??= result.total_count;
        if (
          !Number.isSafeInteger(total) ||
          total < 0 ||
          total > MAX_PR_SOURCE_PAGES * limit ||
          result.total_count !== total ||
          !Array.isArray(result.workflow_runs) ||
          result.workflow_runs.length !== Math.min(limit, total - runs.length)
        )
          break;
        runs.push(...result.workflow_runs);
        if (runs.length === total) return runs;
      }
      throw new Error("incomplete main runs in the pull request creation window");
    },
    getRun: (runId) => json<WorkflowRun>(`/actions/runs/${runId}`),
    getOriginalAttempt: (runId, signal) =>
      json<WorkflowRun>(`/actions/runs/${runId}/attempts/1`, signal),
    listArtifacts: async (runId, filter) => {
      const query = filter
        ? new URLSearchParams({ name: filter.name, per_page: "2" })
        : new URLSearchParams({ per_page: "100" });
      const page = await json<{ total_count: number; artifacts: RunArtifact[] }>(
        `/actions/runs/${runId}/artifacts?${query}`,
        filter?.signal,
      );
      if (
        filter &&
        (!Array.isArray(page.artifacts) || page.total_count !== page.artifacts.length)
      ) {
        throw new Error("incomplete original weights artifact list");
      }
      return page.artifacts;
    },
    downloadArtifact: async (artifactId, maxBytes, signal) => {
      // The API answers with a short-lived redirect to blob storage, which
      // must not receive the token.
      const response = await fetch(
        `${apiUrl}/repos/${repository}/actions/artifacts/${artifactId}/zip`,
        { headers, redirect: "manual", signal: signal ?? null },
      );
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        return bounded(await fetch(location, { signal: signal ?? null }), maxBytes);
      }
      return bounded(response, maxBytes);
    },
  };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function main(): Promise<void> {
  const repository = required("GITHUB_REPOSITORY");
  const shardCount = parseShardCount(process.env.INPUT_SERVER_SHARDS);
  const selection = await selectWeights(
    restActionsClient({
      apiUrl: process.env.GITHUB_API_URL ?? "https://api.github.com",
      repository,
      token: required("GH_TOKEN"),
    }),
    {
      repository,
      currentRunId: required("GITHUB_RUN_ID"),
      pinnedRunId: process.env.INPUT_WEIGHTS_SOURCE_RUN_ID?.trim(),
      pullRequestCreatedAt: process.env.PR_WEIGHTS_CREATED_AT,
    },
  );
  NodeFS.appendFileSync(required("GITHUB_OUTPUT"), formatOutputs(selection, shardCount));
  const summary = formatSummary(selection, shardCount);
  if (process.env.GITHUB_STEP_SUMMARY) {
    NodeFS.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
  process.stdout.write(summary);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`Server shard weights selection failed: ${describe(error)}\n`);
    process.exitCode = 1;
  });
}
