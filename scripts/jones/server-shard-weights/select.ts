// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - CI runs this picker from a sparse checkout without installing dependencies.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";

import {
  DIGEST_PATTERN,
  MAX_WEIGHTS_BYTES,
  RUN_ID_PATTERN,
  SHA_PATTERN,
  parseWeightsEnvelope,
  sha256,
  weightsDigest,
} from "./envelope.ts";
import { loadFixedWeights } from "./fixed.ts";

export const WORKFLOW_PATH = ".github/workflows/ci.yml";
export const SOURCE_BRANCH = "main";
export const DEFAULT_SHARD_COUNT = 8;
const ALLOWED_SHARD_COUNTS = [6, 7, 8, 9];
/** The combined weights file inside each `server-shard-weights-a<attempt>` artifact. */
export const WEIGHTS_FILE_NAME = "server-shard-weights.json";
/**
 * Shards receive the weights through an environment variable, and Linux caps a
 * single one at 128 KiB. Keep room for the name and transport overhead.
 */
export const MAX_TRANSPORT_BYTES = 120_000;

/** The fields needed to qualify an explicit Actions run. */
export interface WorkflowRun {
  id: number;
  run_attempt?: number;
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
  digest?: string;
  workflow_run?: {
    id?: number;
    head_sha?: string;
    head_branch?: string;
    repository_id?: number;
    head_repository_id?: number;
  } | null;
}

export interface ActionsClient {
  getRun(runId: string): Promise<WorkflowRun>;
  listArtifacts(runId: string, name: string): Promise<RunArtifact[]>;
  downloadArtifact(artifactId: number, maxBytes: number): Promise<Uint8Array>;
}

export type Selection =
  | { mode: "checked-in"; reason: string; digest: string }
  | {
      mode: "runtime";
      reason: string;
      sourceRunId: string;
      artifactName: string;
      text: string;
      digest: string;
    };

/** A pinned source that cannot be used. The run must fail rather than switch weights. */
export class SelectionRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SelectionRefusal";
  }
}

type SelectionOptions = {
  repository: string;
  currentRunId: string;
};

function requireSourceRun(run: WorkflowRun, pinnedRunId: string, options: SelectionOptions) {
  if (String(run.id) !== pinnedRunId) throw new Error("the API returned a different run ID");
  if (pinnedRunId === options.currentRunId) throw new Error("it is the current run");
  if (run.repository.full_name !== options.repository) {
    throw new Error("it ran in another repository");
  }
  if (run.head_repository?.full_name !== options.repository) {
    throw new Error("its head is from another repository");
  }
  if (
    run.path !== WORKFLOW_PATH &&
    run.path !== `${WORKFLOW_PATH}@${SOURCE_BRANCH}` &&
    run.path !== `${WORKFLOW_PATH}@refs/heads/${SOURCE_BRANCH}`
  ) {
    throw new Error(`it ran ${run.path}`);
  }
  if (run.event !== "push") throw new Error(`it was a ${run.event} run`);
  if (run.head_branch !== SOURCE_BRANCH) {
    throw new Error(`it ran on ${run.head_branch ?? "no branch"}`);
  }
  if (!SHA_PATTERN.test(run.head_sha)) throw new Error("it has an invalid head SHA");
  if (run.status !== "completed" || run.conclusion !== "success") {
    throw new Error(`it ended ${run.conclusion ?? run.status ?? "unknown"}`);
  }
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

async function readPinnedWeights(
  client: ActionsClient,
  run: WorkflowRun,
  repository: string,
): Promise<{ artifactName: string; text: string }> {
  const attempt = run.run_attempt;
  if (attempt === undefined || !Number.isSafeInteger(attempt) || attempt < 1 || attempt > 1000) {
    throw new Error("it has an invalid attempt");
  }
  const artifactName = `server-shard-weights-a${attempt}`;
  const [artifact, duplicate] = await client.listArtifacts(String(run.id), artifactName);
  if (artifact?.name !== artifactName || duplicate || artifact.expired !== false) {
    throw new Error("it has no unique unexpired combined weights for this attempt");
  }
  const metadata = artifact.workflow_run;
  if (
    (metadata?.id !== undefined && metadata.id !== run.id) ||
    (metadata?.head_sha !== undefined && metadata.head_sha !== run.head_sha) ||
    (metadata?.head_branch !== undefined && metadata.head_branch !== SOURCE_BRANCH) ||
    (metadata?.repository_id !== undefined && metadata.repository_id !== run.repository.id) ||
    (metadata?.head_repository_id !== undefined &&
      metadata.head_repository_id !== run.head_repository?.id) ||
    !Number.isSafeInteger(artifact.id) ||
    artifact.id < 1 ||
    !Number.isSafeInteger(artifact.size_in_bytes) ||
    artifact.size_in_bytes < 1 ||
    artifact.size_in_bytes > MAX_WEIGHTS_BYTES ||
    !artifact.digest?.startsWith("sha256:") ||
    !DIGEST_PATTERN.test(artifact.digest.slice("sha256:".length))
  ) {
    throw new Error(`${artifactName} metadata is invalid`);
  }
  const archive = await client.downloadArtifact(artifact.id, artifact.size_in_bytes);
  if (
    archive.byteLength !== artifact.size_in_bytes ||
    artifact.digest !== `sha256:${sha256(archive)}`
  ) {
    throw new Error(`${artifactName} failed size or digest validation`);
  }
  const text = readSingleZipEntry(archive, {
    name: WEIGHTS_FILE_NAME,
    maxBytes: MAX_WEIGHTS_BYTES,
  });
  const { source } = parseWeightsEnvelope(text);
  const mismatch = [
    source.repository === repository ? undefined : "repository",
    source.workflowRef === `${repository}/${WORKFLOW_PATH}@refs/heads/${SOURCE_BRANCH}`
      ? undefined
      : "workflow",
    source.runId === String(run.id) ? undefined : "run ID",
    source.runAttempt === attempt ? undefined : "attempt",
    source.headSha === run.head_sha ? undefined : "head SHA",
    source.event === "push" ? undefined : "event",
    source.ref === `refs/heads/${SOURCE_BRANCH}` ? undefined : "ref",
  ].filter((field) => field !== undefined);
  if (mismatch.length > 0) {
    throw new Error(`${artifactName} records a different ${mismatch.join(", ")}`);
  }
  if (Buffer.byteLength(text, "utf8") > MAX_TRANSPORT_BYTES) {
    throw new Error(`${artifactName} is too large to hand to the shards`);
  }
  if (!text.endsWith("\n")) throw new Error(`${artifactName} is missing the final newline`);
  return { artifactName, text };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Only an explicit pin uses Actions artifacts. It must qualify or fail the selector. */
export async function selectPinnedWeights(
  client: ActionsClient,
  pinnedRunId: string,
  options: SelectionOptions,
): Promise<Selection> {
  if (!RUN_ID_PATTERN.test(pinnedRunId))
    throw new SelectionRefusal("pinned run ID is not a run ID");
  try {
    const run = await client.getRun(pinnedRunId);
    requireSourceRun(run, pinnedRunId, options);
    const { artifactName, text } = await readPinnedWeights(client, run, options.repository);
    return {
      mode: "runtime",
      reason: `using ${artifactName} from run ${pinnedRunId}`,
      sourceRunId: pinnedRunId,
      artifactName,
      text,
      digest: weightsDigest(text),
    };
  } catch (error) {
    throw new SelectionRefusal(`pinned run ${pinnedRunId}: ${describe(error)}`);
  }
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
    `digest=${selection.digest}`,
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
    lines.push(`- Source run: ${selection.sourceRunId}`);
  }
  lines.push(`- Digest: \`${selection.digest}\``);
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
  const json = async <T>(path: string): Promise<T> => {
    const response = await fetch(`${apiUrl}/repos/${repository}${path}`, {
      headers,
      signal: AbortSignal.timeout(20_000),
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
  return {
    getRun: (runId) => json<WorkflowRun>(`/actions/runs/${runId}`),
    listArtifacts: async (runId, name) => {
      const query = new URLSearchParams({ name, per_page: "2" });
      const page = await json<{ total_count: number; artifacts: RunArtifact[] }>(
        `/actions/runs/${runId}/artifacts?${query}`,
      );
      if (!Array.isArray(page.artifacts) || page.total_count !== page.artifacts.length) {
        throw new Error("incomplete matching weights artifact list");
      }
      return page.artifacts;
    },
    downloadArtifact: async (artifactId, maxBytes) => {
      // The API answers with a short-lived redirect to blob storage, which
      // must not receive the token.
      const response = await fetch(
        `${apiUrl}/repos/${repository}/actions/artifacts/${artifactId}/zip`,
        { headers, redirect: "manual", signal: AbortSignal.timeout(20_000) },
      );
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        return bounded(await fetch(location, { signal: AbortSignal.timeout(20_000) }), maxBytes);
      }
      return bounded(response, maxBytes);
    },
  };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export async function selectWeights(env: NodeJS.ProcessEnv): Promise<Selection> {
  const pin = env.INPUT_WEIGHTS_SOURCE_RUN_ID;
  if (!pin) {
    const { digest } = loadFixedWeights();
    return { mode: "checked-in", reason: "using the map at this checkout", digest };
  }
  const repository = required(env, "GITHUB_REPOSITORY");
  return selectPinnedWeights(
    restActionsClient({
      apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
      repository,
      token: required(env, "GH_TOKEN"),
    }),
    pin,
    { repository, currentRunId: required(env, "GITHUB_RUN_ID") },
  );
}

async function main(): Promise<void> {
  const shardCount = parseShardCount(process.env.INPUT_SERVER_SHARDS);
  const selection = await selectWeights(process.env);
  NodeFS.appendFileSync(
    required(process.env, "GITHUB_OUTPUT"),
    formatOutputs(selection, shardCount),
  );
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
