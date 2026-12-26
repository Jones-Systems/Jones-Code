// Server test results shared through the Jones task cache Worker: main stores one manifest of
// per-file input digests; a pull request shard verifies it against an immutable marker artifact
// and reuses only files whose own input digest matches. Any cache failure runs the shard fresh.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import { caseResults } from "./server-result-cases.mjs";
import { decodeTestReceipt, serverShardCommand } from "./test-receipt.cjs";

// Server-relative tests that always run fresh. The pilot driver keeps the same list.
export const alwaysFresh = [
  "benchmarks/transferBudgetV2.integration.test.ts",
  "src/jones/hostService/systemServiceControl.test.ts",
];

export const manifestSchema = "jones.server-result-manifest/v1";
export const markerPrefix = "jones-server-r2-manifest-v1-";
export const canonicalRepository = "Jones-Systems/Jones-Code";
// Cloudflare's WAF rejects generic HTTP clients (error 1010); Vite+ identifies itself like this.
export const workerUserAgent = "vite-task/1.9.0";
export const valueLimit = 4 * 1024 * 1024;
const responseLimit = 20 * 1024 * 1024;
const maxEntries = 16;
const maxAhead = 20;
const canonicalPaths = [".github/workflows/ci.yml", ".github/workflows/ci.yml@refs/heads/main"];
const sha256Pattern = /^[a-f0-9]{64}$/;
const commitPattern = /^[a-f0-9]{40}$/;

export const sha256 = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export const escapeWorkflowMessage = (message) =>
  message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/** A reason the shard runs fresh. Never a test failure. */
export class CacheFallback extends Error {
  constructor(reason, detail) {
    super(reason + (detail ? ": " + detail : ""));
    this.name = "CacheFallback";
    this.reason = reason;
    this.detail = detail;
  }
}

function head(major, length) {
  if (length < 24) return Buffer.of((major << 5) | length);
  if (length <= 0xff) return Buffer.of((major << 5) | 24, length);
  if (length <= 0xffff) return Buffer.of((major << 5) | 25, length >> 8, length & 0xff);
  const bytes = Buffer.alloc(5);
  bytes[0] = (major << 5) | 26;
  bytes.writeUInt32BE(length, 1);
  return bytes;
}

/** A definite-length map of text keys to byte strings, as the Worker's decodeEnvelope reads it. */
export function encodeEnvelope(fields) {
  const names = Object.keys(fields);
  const chunks = [head(5, names.length)];
  for (const name of names) {
    const key = Buffer.from(name, "utf8");
    const value = Buffer.from(fields[name]);
    chunks.push(head(3, key.length), key, head(2, value.length), value);
  }
  return Buffer.concat(chunks);
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }
  fail(detail) {
    throw new CacheFallback("malformed-cbor", detail);
  }
  byte() {
    if (this.offset >= this.bytes.length) this.fail("truncated");
    return this.bytes[this.offset++];
  }
  head() {
    const first = this.byte();
    const major = first >> 5;
    const info = first & 31;
    if (info < 24) return [major, info];
    if (info > 26) this.fail("unsupported length");
    let length = 0;
    for (let index = 0; index < 2 ** (info - 24); index += 1) length = length * 256 + this.byte();
    return [major, length];
  }
  take(length) {
    if (length > this.bytes.length - this.offset) this.fail("truncated");
    const value = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }
  text() {
    const [major, length] = this.head();
    if (major !== 3) this.fail("expected text");
    return Buffer.from(this.take(length)).toString("utf8");
  }
  bytesValue(limit) {
    const [major, length] = this.head();
    if (major !== 2) this.fail("expected bytes");
    if (length > limit) throw new CacheFallback("value-too-large", String(length));
    return this.take(length);
  }
  nullable() {
    if (this.bytes[this.offset] === 0xf6) {
      this.offset += 1;
      return null;
    }
    return this.text();
  }
  done() {
    if (this.offset !== this.bytes.length) this.fail("trailing bytes");
  }
}

/** The Worker's /fetch response: `exact` candidates (newest first) or a `fallback` key. */
export function decodeFetchResponse(bytes) {
  const reader = new Reader(bytes);
  const [major, pairs] = reader.head();
  if (major !== 5 || pairs !== 2) reader.fail("expected a two-field map");
  let kind;
  let entries;
  let key;
  for (let index = 0; index < pairs; index += 1) {
    const name = reader.text();
    if (name === "kind" && kind === undefined) kind = reader.text();
    else if (name === "entries" && entries === undefined) {
      const [arrayMajor, count] = reader.head();
      if (arrayMajor !== 4 || count > maxEntries) reader.fail("bad entries");
      entries = [];
      for (let entry = 0; entry < count; entry += 1) {
        const [entryMajor, fields] = reader.head();
        if (entryMajor !== 5 || fields !== 2) reader.fail("bad entry");
        const item = {};
        for (let field = 0; field < fields; field += 1) {
          const fieldName = reader.text();
          if (fieldName === "value" && item.value === undefined)
            item.value = reader.bytesValue(valueLimit);
          else if (fieldName === "blob_id" && item.blobId === undefined)
            item.blobId = reader.nullable();
          else reader.fail("unknown entry field");
        }
        entries.push(item);
      }
    } else if (name === "key" && key === undefined) key = reader.bytesValue(16 * 1024);
    else reader.fail("unknown field");
  }
  reader.done();
  if (kind === "exact" && entries && key === undefined) return { kind, entries };
  if (kind === "fallback" && key && entries === undefined) return { kind, key };
  throw new CacheFallback("malformed-cbor", "unexpected response shape");
}

export function cleanEndpoint(value, { allowLoopbackHttp = false } = {}) {
  if (typeof value !== "string" || /[\p{Cc}\s\\]/u.test(value) || !URL.canParse(value))
    return false;
  const url = new URL(value);
  const loopback = allowLoopbackHttp && url.protocol === "http:" && url.hostname === "127.0.0.1";
  return (
    (url.protocol === "https:" || loopback) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}

const trimSlash = (value) => new URL(value).href.replace(/\/$/, "");

export function manifestKey({ repository, commit, run, attempt }) {
  return Buffer.from(
    JSON.stringify([manifestSchema, repository, commit, String(run), String(attempt)]),
  );
}

// One association for the namespace; the Worker replaces it on each publication.
const secondaryKey = Buffer.from(manifestSchema);

/** The multipart `metadata` body the Worker's store handler reads. */
export function storeRequestBody(identity, value, boundary) {
  const metadata = encodeEnvelope({
    key: manifestKey(identity),
    secondary_key: secondaryKey,
    value,
  });
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/cbor\r\n\r\n`,
    ),
    metadata,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

/** A multipart request whose random boundary appears only in its own delimiters. */
function storeRequest(identity, value) {
  for (;;) {
    const boundary = "jones-" + NodeCrypto.randomBytes(16).toString("hex");
    const request = storeRequestBody(identity, value, boundary);
    if (request.body.toString("latin1").split(boundary).length === 3) return request;
  }
}

async function readLimited(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new CacheFallback("response-too-large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function statusReason(status, text) {
  const edge = /error code:?\s*(\d{4})/i.exec(text)?.[1];
  if (edge) return "cloudflare-" + edge;
  if (status === 429) return "rate-limited";
  if (status === 401 || status === 403) return "denied-" + status;
  if (status >= 500) return "server-error-" + status;
  return "http-" + status;
}

/** One bounded attempt: no retries, no redirects. Returns the body bytes of a 2xx response. */
export async function workerRequest(
  url,
  { method, headers, body, timeoutMs, fetchImpl = globalThis.fetch, limit = responseLimit },
) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(url, { method, headers, body, redirect: "error", signal });
    if (response.status < 200 || response.status > 299) {
      const text = (await readLimited(response, 2048).catch(() => Buffer.alloc(0))).toString(
        "utf8",
      );
      if (response.status === 404 && !/error code/i.test(text)) throw new CacheFallback("miss");
      throw new CacheFallback(statusReason(response.status, text));
    }
    return {
      status: response.status,
      bytes: await readLimited(response, limit),
      headers: response.headers,
    };
  } catch (error) {
    if (error instanceof CacheFallback) throw error;
    if (signal.aborted || error?.name === "TimeoutError" || error?.name === "AbortError")
      throw new CacheFallback("timeout");
    if (/redirect/i.test(String(error?.cause?.message ?? error?.message)))
      throw new CacheFallback("redirect");
    // Never put arbitrary exception text or a request URL into the credential-free handoff.
    const code = error?.cause?.code;
    const detail = [
      "ECONNRESET",
      "ECONNREFUSED",
      "EAI_AGAIN",
      "ENOTFOUND",
      "ETIMEDOUT",
      "UND_ERR_SOCKET",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_BODY_TIMEOUT",
    ].includes(code)
      ? code
      : undefined;
    throw new CacheFallback("network-error", detail);
  }
}

// Shards arrive together. Jitter each retry independently to avoid another burst.
// Only the Worker request (including its streamed CBOR) is repeatable. GitHub, OIDC,
// association misses and manifest integrity checks stay outside the retry loop.
async function retryManifestRequest(
  operation,
  { sleep = NodeTimersPromises.setTimeout, retryDelayMs },
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (
        attempt >= 3 ||
        !(error instanceof CacheFallback) ||
        !/^(?:server-error-5\d\d|rate-limited|timeout|network-error|malformed-cbor)$/.test(
          error.reason,
        )
      )
        throw error;
      await sleep(retryDelayMs ?? 5_000 + Math.floor(Math.random() * 5_000));
    }
  }
}

/** The exact `value` bytes of the entry whose SHA-256 the canonical main marker named. */
export async function fetchManifestBytes({
  endpoint,
  token,
  identity,
  expectedSha256,
  timeoutMs = 15_000,
  retryDelayMs,
  sleep,
  fetchImpl,
}) {
  const body = encodeEnvelope({ key: manifestKey(identity), secondary_key: secondaryKey });
  const request = {
    method: "POST",
    headers: {
      "Content-Type": "application/cbor",
      Accept: "application/cbor",
      "User-Agent": workerUserAgent,
      "X-Jones-Task-Cache-Read-Token": token,
    },
    body,
    timeoutMs,
    fetchImpl,
  };
  const url = trimSlash(endpoint) + "/fetch";
  const response = await retryManifestRequest(
    async () => {
      const { bytes } = await workerRequest(url, request);
      return decodeFetchResponse(bytes);
    },
    { sleep, retryDelayMs },
  );
  if (response.kind !== "exact") throw new CacheFallback("miss", "association only");
  const match = response.entries.find((entry) => sha256(entry.value) === expectedSha256);
  if (!match) throw new CacheFallback("sha256-mismatch", response.entries.length + " candidates");
  return match.value;
}

export async function storeManifestBytes({
  endpoint,
  oidcToken,
  identity,
  value,
  timeoutMs = 60_000,
  retryDelayMs,
  sleep,
  fetchImpl,
}) {
  if (value.length > valueLimit) throw new CacheFallback("value-too-large", String(value.length));
  // A timeout can follow an accepted store. Resend the exact same producer key,
  // inline manifest, authorization and multipart boundary, even in that case.
  const request = storeRequest(identity, value);
  const url = trimSlash(endpoint) + "/store";
  const options = {
    method: "POST",
    headers: {
      "Content-Type": request.contentType,
      Authorization: "Bearer " + oidcToken,
      "User-Agent": workerUserAgent,
    },
    body: request.body,
    timeoutMs,
    fetchImpl,
  };
  await retryManifestRequest(() => workerRequest(url, options), { sleep, retryDelayMs });
}

export async function requestOidcToken({
  url,
  requestToken,
  audience,
  timeoutMs = 15_000,
  fetchImpl,
}) {
  if (!url || !requestToken) throw new CacheFallback("missing-oidc");
  const target = URL.parse(url);
  if (!target) throw new CacheFallback("malformed-oidc");
  target.searchParams.set("audience", audience);
  const { bytes } = await workerRequest(target.href, {
    method: "GET",
    headers: { Authorization: "Bearer " + requestToken, "User-Agent": "jones-server-result-cache" },
    timeoutMs,
    fetchImpl,
    limit: 64 * 1024,
  });
  let value;
  try {
    value = JSON.parse(bytes.toString("utf8")).value;
  } catch {
    throw new CacheFallback("malformed-oidc");
  }
  if (
    typeof value !== "string" ||
    value.length > 16 * 1024 ||
    !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)
  )
    throw new CacheFallback("malformed-oidc");
  return value;
}

const countOf = (value) => Number.isSafeInteger(value) && value >= 0;

// Reports from another runner may name modules under another checkout root.
function moduleName(name, serverRoot) {
  if (!NodePath.isAbsolute(name)) return name;
  const resolved = NodePath.resolve(name);
  const inside = NodePath.relative(serverRoot, resolved);
  if (inside && inside !== ".." && !inside.startsWith("../") && !NodePath.isAbsolute(inside))
    return resolved;
  const marker = "/apps/server/";
  const index = resolved.indexOf(marker);
  return index < 0 ? resolved : NodePath.join(serverRoot, resolved.slice(index + marker.length));
}

/** Per-file `{ cases, caseDigest, passed, skipped, failed }` from a passing Vitest JSON report. */
export function caseOutcomes(report, serverRoot) {
  const modules = report.testResults.map((module) => ({
    ...module,
    name: moduleName(module.name, serverRoot),
  }));
  const digests = caseResults({ ...report, testResults: modules }, serverRoot);
  const outcomes = new Map();
  for (const module of modules) {
    const file = NodePath.relative(serverRoot, module.name);
    const counts = { passed: 0, skipped: 0, failed: 0 };
    for (const test of module.assertionResults) {
      if (test.status === "passed") counts.passed += 1;
      else if (test.status === "failed") counts.failed += 1;
      else counts.skipped += 1;
    }
    outcomes.set(file, { ...digests.get(file), ...counts });
  }
  return outcomes;
}

export function buildManifest({ producer, runtime, shardCount, entries, sharedDigest }) {
  const files = {};
  for (const [file, entry] of [...entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
    files[file] = {
      inputDigest: entry.inputDigest,
      caseDigest: entry.caseDigest,
      passed: entry.passed,
      skipped: entry.skipped,
      failed: entry.failed,
    };
  }
  const bytes = Buffer.from(
    JSON.stringify({ schema: manifestSchema, producer, runtime, shardCount, sharedDigest, files }),
  );
  if (bytes.length > valueLimit) throw new CacheFallback("value-too-large", String(bytes.length));
  return { bytes, sha256: sha256(bytes) };
}

/** Parse manifest bytes and require the exact producer binding and local runtime. */
export function parseManifest(bytes, producer, runtime) {
  let manifest;
  try {
    manifest = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new CacheFallback("manifest-invalid", "not JSON");
  }
  if (manifest?.schema !== manifestSchema) throw new CacheFallback("manifest-invalid", "schema");
  if (
    manifest.sharedDigest !== undefined &&
    (typeof manifest.sharedDigest !== "string" || !sha256Pattern.test(manifest.sharedDigest))
  )
    throw new CacheFallback("manifest-invalid", "sharedDigest");
  const bound = manifest.producer;
  if (
    bound?.repository !== producer.repository ||
    bound.commit !== producer.commit ||
    String(bound.run) !== String(producer.run) ||
    String(bound.attempt) !== String(producer.attempt)
  )
    throw new CacheFallback("metadata-mismatch", "producer");
  for (const name of ["node", "platform", "arch"])
    if (manifest.runtime?.[name] !== runtime[name])
      throw new CacheFallback("runtime-mismatch", name);
  const files = manifest.files;
  if (!files || typeof files !== "object" || Array.isArray(files))
    throw new CacheFallback("manifest-invalid", "files");
  for (const entry of Object.values(files)) {
    if (
      !sha256Pattern.test(entry?.inputDigest ?? "") ||
      !sha256Pattern.test(entry.caseDigest ?? "") ||
      !countOf(entry.passed) ||
      entry.passed < 1 ||
      !countOf(entry.skipped) ||
      entry.failed !== 0
    )
      throw new CacheFallback("manifest-invalid", "entry");
  }
  return manifest;
}

export function markerName({ commit, attempt, sha256: digest }) {
  return `${markerPrefix}${commit.slice(0, 12)}-a${attempt}-${digest}`;
}

export function parseMarkerName(name) {
  const match = new RegExp(
    "^" + markerPrefix + "([a-f0-9]{12})-a([1-9][0-9]{0,3})-([a-f0-9]{64})$",
  ).exec(name);
  return match ? { commit12: match[1], attempt: match[2], sha256: match[3] } : null;
}

async function githubJson(api, path, { token, timeoutMs = 15_000, fetchImpl }) {
  const { bytes } = await workerRequest(api + path, {
    method: "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + token,
      "User-Agent": "jones-server-result-cache",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    timeoutMs,
    fetchImpl,
    limit: 8 * 1024 * 1024,
  }).catch((error) => {
    if (error instanceof CacheFallback)
      throw new CacheFallback("github-" + error.reason, path.split("?")[0]);
    throw error;
  });
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new CacheFallback("github-malformed", path.split("?")[0]);
  }
}

// A main run uploads dozens of artifacts; the marker can be past the first page.
async function runArtifacts(api, repository, run, options) {
  const artifacts = [];
  for (let page = 1; page <= 5; page += 1) {
    const listing = await githubJson(
      api,
      `/repos/${repository}/actions/runs/${run}/artifacts?per_page=100&page=${page}`,
      options,
    );
    const items = Array.isArray(listing?.artifacts) ? listing.artifacts : [];
    artifacts.push(...items);
    if (items.length < 100) break;
  }
  return artifacts;
}

const publisherJob = "Server Cache (main R2 publisher)";

async function hasSuccessfulServerJobs(api, repository, run, attempt, options) {
  const missing = new Set([
    publisherJob,
    ...Array.from({ length: 8 }, (_, i) => `Test Server ${i + 1}`),
  ]);
  for (let page = 1; page <= 5; page += 1) {
    const listing = await githubJson(
      api,
      `/repos/${repository}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
      options,
    );
    if (!Array.isArray(listing?.jobs)) return false;
    for (const job of listing.jobs) {
      const name = job?.name;
      if (typeof name !== "string" || (name !== publisherJob && !name.startsWith("Test Server ")))
        continue;
      if (job.status !== "completed" || job.conclusion !== "success") return false;
      missing.delete(name);
    }
    if (listing.jobs.length < 100 || listing.total_count === page * 100) return missing.size === 0;
  }
  // An uninspected page could contain another server job that did not pass.
  return false;
}

// A branch can advance while the PR checkout waits for a runner. Use GitHub's
// reachability and commit counts instead of positions in a paginated history.
async function producerDistance(api, repository, baseSha, commit, options) {
  if (commit === baseSha) return 0;
  const comparison = await githubJson(
    api,
    `/repos/${repository}/compare/${baseSha}...${commit}?per_page=1`,
    options,
  );
  const { status, ahead_by: ahead, behind_by: behind } = comparison ?? {};
  if (!Number.isSafeInteger(ahead) || ahead < 0 || !Number.isSafeInteger(behind) || behind < 0)
    throw new CacheFallback("github-malformed", "compare");
  if (status === "behind" && ahead === 0 && behind > 0) return -behind;
  if (status === "ahead" && behind === 0 && ahead > 0 && ahead <= maxAhead) return ahead;
  return null;
}

/** The closest canonical main push with an immutable marker and successful server results. */
export async function resolveProducer({
  api,
  repository,
  token,
  baseSha,
  fetchImpl,
  timeoutMs,
  lookback = 30,
  candidates = 20,
}) {
  const options = { token, fetchImpl, timeoutMs };
  const runs = await githubJson(
    api,
    `/repos/${repository}/actions/workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=${lookback}`,
    options,
  );
  if (!Array.isArray(runs?.workflow_runs)) throw new CacheFallback("github-malformed", "runs");
  let closest;
  let closestDistance = Infinity;
  let examined = 0;
  for (const run of runs.workflow_runs.slice(0, lookback)) {
    if (
      run?.head_branch !== "main" ||
      run.event !== "push" ||
      run.status !== "completed" ||
      (run.conclusion !== "success" && run.conclusion !== "failure") ||
      !canonicalPaths.includes(run.path) ||
      run.repository?.full_name !== repository ||
      !commitPattern.test(run.head_sha ?? "") ||
      !Number.isSafeInteger(run.id)
    )
      continue;
    if (examined >= candidates) break;
    const markers = (await runArtifacts(api, repository, run.id, options))
      .filter((artifact) => artifact?.expired === false)
      .map((artifact) => parseMarkerName(artifact.name))
      .filter((marker) => marker?.commit12 === run.head_sha.slice(0, 12))
      .sort((a, b) => Number(b.attempt) - Number(a.attempt));
    // A green tree replay skips publication. Bound these extra artifact probes
    // by lookback while retaining the existing budget for failed workflows.
    if (run.conclusion === "success" && !markers.length) continue;
    examined += 1;
    let verified;
    const checkedAttempts = new Set();
    for (const marker of markers) {
      if (checkedAttempts.has(marker.attempt)) continue;
      checkedAttempts.add(marker.attempt);
      if (
        run.conclusion === "success" ||
        (await hasSuccessfulServerJobs(api, repository, run.id, marker.attempt, options))
      ) {
        verified = marker;
        break;
      }
    }
    if (!verified) continue;
    const distance = await producerDistance(api, repository, baseSha, run.head_sha, options);
    if (distance === null) continue;
    const closer = Math.abs(distance) < Math.abs(closestDistance);
    const ancestorTie = distance < 0 && distance === -closestDistance;
    if (!closer && !ancestorTie) continue;
    closest = {
      repository,
      commit: run.head_sha,
      run: String(run.id),
      attempt: verified.attempt,
      manifestSha256: verified.sha256,
    };
    closestDistance = distance;
    if (distance === 0) break;
  }
  if (closest) return closest;
  throw new CacheFallback("no-canonical-producer", examined + " candidates");
}

// Only test-affecting settings belong here. Run identity, shards, output
// paths and credentials must never enter the environment fingerprint.
export function serverEnvironmentDigest(env) {
  const scratch = env.JONES_CHECKOUT_TEST_SCRATCH;
  const epoch = cacheEpoch(env);
  const mode =
    scratch &&
    env.RUNNER_TEMP &&
    NodePath.isAbsolute(scratch) &&
    !scratch.startsWith("/tmp/") &&
    scratch === NodePath.join(env.RUNNER_TEMP, "jones-checkout-scratch")
      ? ["runner-temp", "jones-checkout-scratch"]
      : (scratch ?? null);
  return sha256(
    JSON.stringify([
      env.CI,
      env.GITHUB_ACTIONS,
      env.NODE_ENV,
      env.NODE_OPTIONS,
      env.TZ,
      env.LANG,
      env.LC_ALL,
      env.ImageVersion,
      mode,
      ...(epoch ? [epoch] : []),
    ]),
  );
}

export function cacheEpoch(env) {
  return env.JONES_SERVER_R2_CACHE_EPOCH || null;
}

function checkoutBaseSha(pull, cwd) {
  if (!commitPattern.test(pull.head?.sha ?? "")) return pull.base.sha;
  try {
    // Read the commit object so the recorded parents are visible even at depth one.
    const commit = NodeChildProcess.execFileSync(
      "git",
      ["--no-replace-objects", "cat-file", "commit", "HEAD"],
      {
        cwd,
        encoding: "utf8",
        env: { ...childEnvironment(process.env), GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const parents = [...commit.split("\n\n", 1)[0].matchAll(/^parent ([a-f0-9]{40})$/gm)];
    if (parents.length === 2 && parents[1][1] === pull.head.sha) return parents[0][1];
  } catch {
    // An unavailable Git checkout leaves the event base as the fallback.
  }
  return pull.base.sha;
}

/** Whether this shard may read the cache, and the base it should compare against. */
export function cacheEnvironment(env, { allowLoopbackHttp = false, cwd } = {}) {
  const no = (reason) => ({ enabled: false, reason });
  if (env.JONES_SERVER_R2_CACHE === "off") return no("disabled");
  if (Number(env.GITHUB_RUN_ATTEMPT) > 1) return no("rerun");
  if (!env.JONES_TASK_CACHE_URL) return no("missing-endpoint");
  if (!cleanEndpoint(env.JONES_TASK_CACHE_URL, { allowLoopbackHttp }))
    return no("invalid-endpoint");
  const token = env.T3_TASK_CACHE_READ_TOKEN;
  if (!token) return no("missing-read-token");
  if (/[^!-~]/.test(token)) return no("invalid-read-token");
  if (env.GITHUB_REPOSITORY !== canonicalRepository) return no("foreign-repository");
  if (env.GITHUB_EVENT_NAME !== "pull_request") return no("not-pull-request");
  if (env.GITHUB_ACTOR === "dependabot[bot]") return no("untrusted-actor");
  const githubToken = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (!githubToken) return no("missing-github-token");
  let event;
  try {
    event = JSON.parse(NodeFS.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    return no("unreadable-event");
  }
  const pull = event?.pull_request;
  if (pull?.head?.repo?.full_name !== canonicalRepository || pull.user?.login === "dependabot[bot]")
    return no("untrusted-head");
  if (!commitPattern.test(pull.base?.sha ?? "")) return no("missing-base");
  const api = env.GITHUB_API_URL || "https://api.github.com";
  if (!cleanEndpoint(api, { allowLoopbackHttp })) return no("invalid-api");
  return {
    enabled: true,
    endpoint: env.JONES_TASK_CACHE_URL,
    readToken: token,
    githubToken,
    api: trimSlash(api),
    repository: env.GITHUB_REPOSITORY,
    baseSha: checkoutBaseSha(pull, cwd),
  };
}

/** A retry of the same run must not rotate a disagreement out of the audit. */
export function chooseAudit(hits, { commit, run, shard }) {
  if (hits.length === 0) return null;
  const sorted = [...hits].sort();
  const seed = sha256([commit, run, shard].join("\0"));
  return sorted[Number.parseInt(seed.slice(0, 8), 16) % sorted.length];
}

/**
 * Split a shard into verified reusable files and files to run fresh. Returns a fallback
 * plan instead of throwing for any cache problem.
 */
export function freshPlan(files, reason, detail, stage) {
  return {
    mode: "fallback",
    reason,
    detail: detail ?? null,
    ...(stage ? { stage } : {}),
    freshFiles: [...files],
    cachedFiles: [],
    audit: null,
  };
}

// The credential-bearing step loads only Node builtins and the pure case digest helper.
// Preserve the exact bytes so the next process can repeat the integrity checks.
export async function prepareManifest({
  env,
  runtime,
  fetchImpl,
  allowLoopbackHttp,
  timeoutMs,
  retryDelayMs,
  sleep,
}) {
  let stage = "github";
  try {
    const config = cacheEnvironment(env, { allowLoopbackHttp });
    if (!config.enabled) return { reason: config.reason };
    const producer = await resolveProducer({
      api: config.api,
      repository: config.repository,
      token: config.githubToken,
      baseSha: config.baseSha,
      fetchImpl,
      timeoutMs,
    });
    stage = "fetch";
    const bytes = await fetchManifestBytes({
      endpoint: config.endpoint,
      token: config.readToken,
      identity: producer,
      expectedSha256: producer.manifestSha256,
      fetchImpl,
      timeoutMs,
      retryDelayMs,
      sleep,
    });
    stage = "integrity";
    parseManifest(bytes, producer, runtime);
    const epoch = cacheEpoch(env);
    return {
      producer,
      value: bytes.toString("base64"),
      ...(epoch ? { cacheEpoch: epoch } : {}),
    };
  } catch (error) {
    if (!(error instanceof CacheFallback)) return { reason: "prepare-error", stage };
    if (error.reason === "malformed-cbor" || error.reason === "value-too-large") stage = "decode";
    if (error.reason === "sha256-mismatch") stage = "integrity";
    return { reason: error.reason, detail: error.detail ?? null, stage };
  }
}

export function planShard({ files, shard, env, inputs, runtime, prepared }) {
  const fresh = (reason, detail, stage) => freshPlan(files, reason, detail, stage);
  if (Number(env.GITHUB_RUN_ATTEMPT) > 1) return fresh("rerun");
  try {
    if (prepared.reason) return fresh(prepared.reason, prepared.detail, prepared.stage);
    const { producer, value } = prepared;
    const bytes = Buffer.from(value, "base64");
    if (producer.repository !== canonicalRepository || sha256(bytes) !== producer.manifestSha256)
      return fresh("sha256-mismatch", null, "integrity");
    const manifest = parseManifest(bytes, producer, runtime);
    const cached = [];
    const misses = [];
    for (const file of files) {
      const entry = manifest.files[file];
      const current = entry && !alwaysFresh.includes(file) ? inputs.inspect(file) : undefined;
      if (current?.eligible && current.inputDigest === entry.inputDigest) cached.push(file);
      else misses.push(file);
    }
    const audit = chooseAudit(cached, {
      commit: env.GITHUB_SHA,
      run: env.GITHUB_RUN_ID,
      shard,
    });
    let detail = null;
    if (!cached.length && manifest.sharedDigest) {
      const current = inputs.shared?.().digest;
      if (current)
        detail = current === manifest.sharedDigest ? "all-files-changed" : "shared-inputs-changed";
    }
    return {
      mode: "r2",
      reason: cached.length === 0 ? "no-hits" : null,
      detail,
      producer,
      manifest,
      manifestSha256: producer.manifestSha256,
      cachedFiles: cached.filter((file) => file !== audit),
      freshFiles: [...misses, ...(audit ? [audit] : [])].sort(),
      audit,
    };
  } catch (error) {
    if (error instanceof CacheFallback) return fresh(error.reason, error.detail, "integrity");
    return fresh("planner-error", error?.name);
  }
}

/** Environment for Vitest: never the cache credentials, and never the include marker. */
export function childEnvironment(env) {
  const child = { ...env };
  for (const name of Object.keys(child)) {
    if (
      /^(?:VP_REMOTE_CACHE|JONES_TASK_CACHE|JONES_SERVER_R2_|T3_TASK_CACHE|ACTIONS_ID_TOKEN)/.test(
        name,
      ) ||
      name === "GH_TOKEN" ||
      name === "GITHUB_TOKEN" ||
      name === "T3_CACHED_TEST_INCLUDE"
    )
      delete child[name];
  }
  return child;
}

const auditFields = ["caseDigest", "passed", "skipped", "failed"];

/** Every planned file is either reused or run fresh, exactly once; the audit runs fresh. */
export function reconcileShard(planned, plan) {
  const seen = new Set();
  for (const file of [...plan.cachedFiles, ...plan.freshFiles]) {
    if (seen.has(file)) throw new Error("Server shard accounts for a file twice: " + file);
    seen.add(file);
  }
  if (seen.size !== planned.length || planned.some((file) => !seen.has(file)))
    throw new Error("Server shard plan does not account for every planned file exactly once");
  if (plan.audit && !plan.freshFiles.includes(plan.audit))
    throw new Error("The cache audit must run fresh");
  for (const file of plan.cachedFiles)
    if (!plan.manifest?.files?.[file])
      throw new Error("Reused file has no manifest entry: " + file);
}

/** The audit must reproduce the cached outcome exactly; other fresh files just must have run. */
export function verifyAudit(plan, outcomes) {
  if (
    outcomes.size !== plan.freshFiles.length ||
    plan.freshFiles.some((file) => !outcomes.has(file))
  )
    throw new Error("Hosted report does not match the fresh files of the server shard");
  if (!plan.audit) return null;
  const fresh = outcomes.get(plan.audit);
  const cached = plan.manifest.files[plan.audit];
  const differing = auditFields.filter((field) => fresh[field] !== cached[field]);
  return { file: plan.audit, matched: differing.length === 0, differing };
}

// A failing file (including an afterAll leak) cannot produce passing cache evidence.
// It can still prove a disagreement with the cached pass.
export function failedAudit(plan, report, serverRoot) {
  if (report?.success !== false || !Array.isArray(report.testResults)) return null;
  const remaining = new Set(plan.freshFiles);
  let auditFailed = false;
  let total = 0;
  let failed = 0;
  for (const module of report.testResults) {
    if (
      typeof module?.name !== "string" ||
      !["passed", "failed"].includes(module.status) ||
      !Array.isArray(module.assertionResults)
    )
      return null;
    const file = NodePath.relative(serverRoot, moduleName(module.name, serverRoot));
    if (!remaining.delete(file)) return null;
    for (const test of module.assertionResults) {
      if (
        typeof test?.title !== "string" ||
        !Array.isArray(test.ancestorTitles) ||
        !test.ancestorTitles.every((title) => typeof title === "string") ||
        !["passed", "failed", "skipped", "todo"].includes(test.status)
      )
        return null;
      total++;
      if (test.status === "failed") {
        if (module.status !== "failed") return null;
        failed++;
      }
    }
    if (file === plan.audit && module.status === "failed") auditFailed = true;
  }
  if (remaining.size || total !== report.numTotalTests || failed !== report.numFailedTests)
    return null;
  return auditFailed ? { file: plan.audit, differing: ["moduleStatus"] } : null;
}

export function cacheEscapeAlarm({ plan, audit, outcome, consumer, shard, epoch, lane }) {
  const { file, differing } = audit;
  const cached = plan.manifest.files[file];
  return {
    event: "jones_ci_cache_escape_alarm",
    severity: "P0",
    file,
    inputDigest: cached.inputDigest,
    cachedProducer: { ...plan.producer, outcome: cached },
    freshRun: { ...consumer, shard, outcome, differing },
    executionMode: { cache: plan.mode, lane, isolate: lane !== "pure" },
    cacheEpoch: epoch,
    remediation:
      "Bump JONES_SERVER_R2_CACHE_EPOCH in CI, rerun the shard fresh, and investigate the disagreement before reusing results.",
  };
}

/** `server-result-cache.json`: how each file of the shard was satisfied, for Server Timings. */
export function shardEvidence({
  plan,
  outcomes,
  audit,
  consumer,
  shard,
  weightsDigest,
  elapsedMs,
}) {
  const files = {};
  for (const file of plan.freshFiles)
    files[file] = { ...outcomes.get(file), execution: "fresh", producer: consumer };
  for (const file of plan.cachedFiles) {
    const entry = plan.manifest.files[file];
    files[file] = {
      caseDigest: entry.caseDigest,
      passed: entry.passed,
      skipped: entry.skipped,
      failed: entry.failed,
      inputDigest: entry.inputDigest,
      execution: "cached",
      producer: plan.producer,
    };
  }
  return {
    schema: "jones.server-result-cache/v1",
    ...consumer,
    shard,
    // Only the hosted lane runner writes this evidence. Its files overlap in time, so Server
    // Timings takes no serial weights from it.
    executionMode: "parallel",
    weightsDigest: weightsDigest || null,
    elapsedMs,
    cacheHits: plan.cachedFiles.length,
    audit: audit
      ? { file: audit.file, matched: audit.matched, expected: plan.manifest.files[audit.file] }
      : null,
    restoredKey: null,
    r2: {
      mode: plan.mode,
      reason: plan.reason,
      detail: plan.detail,
      ...(plan.stage ? { stage: plan.stage } : {}),
      producer: plan.producer ?? null,
      manifestSha256: plan.manifestSha256 ?? null,
      cached: plan.cachedFiles.length,
      fresh: plan.freshFiles.length,
    },
    files,
  };
}

// Receipts are stamped by the runner that produced them; allow for a little clock skew.
const receiptClockSkewMs = 5 * 60_000;

function readReceipts(
  directory,
  { attempt, repository, commit, run },
  expectedShards,
  now = Date.now(),
) {
  if (!Number.isSafeInteger(expectedShards) || expectedShards < 1)
    throw new Error("Expected --expected-shards with a positive shard count");
  let environmentDigest;
  let executionMode;
  const shards = new Map();
  const names = NodeFS.readdirSync(directory).filter((name) =>
    new RegExp(`^test-cases-test_server-a${attempt}-s\\d+$`).test(name),
  );
  for (const name of names) {
    const receipt = JSON.parse(
      NodeFS.readFileSync(NodePath.join(directory, name, "test-receipt.json"), "utf8"),
    );
    const reportBytes = NodeFS.readFileSync(NodePath.join(directory, name, "test-results.json"));
    // Only the serial test command or the hosted lane runner, each with its own shard, is valid evidence.
    const shard = serverShardCommand(receipt.command);
    let decoded = null;
    try {
      decoded = decodeTestReceipt(receipt);
    } catch {
      // An undecodable receipt is rejected with the others below.
    }
    if (
      !decoded ||
      receipt.job !== "test_server" ||
      receipt.outcome !== "success" ||
      receipt.repository !== repository ||
      receipt.commit !== commit ||
      receipt.eventCommit !== commit ||
      receipt.run !== run ||
      receipt.attempt !== attempt ||
      receipt.event !== "push" ||
      receipt.ref !== "refs/heads/main" ||
      receipt.reportSha256 !== sha256(reportBytes) ||
      !shard ||
      // Parallel files are valid evidence only when the receipt itself records that mode.
      (shard.mode === "parallel" && decoded.version !== 2) ||
      shard.count !== expectedShards ||
      shard.index > expectedShards ||
      !sha256Pattern.test(receipt.serverEnvironmentDigest ?? "") ||
      (environmentDigest && environmentDigest !== receipt.serverEnvironmentDigest) ||
      (executionMode && executionMode !== shard.mode)
    )
      throw new Error("Receipt does not belong to this fresh main run: " + name);
    const report = JSON.parse(reportBytes);
    if (
      decoded.version === 2 &&
      (Date.parse(decoded.freshProducedAt) > now + receiptClockSkewMs ||
        decoded.fileTimings === null ||
        Object.keys(decoded.fileTimings).length !== report?.testResults?.length)
    )
      throw new Error("Receipt timing evidence is incomplete or from the future: " + name);
    environmentDigest = receipt.serverEnvironmentDigest;
    executionMode = shard.mode;
    if (shards.has(shard.index)) throw new Error("Duplicate shard receipt " + shard.index);
    shards.set(shard.index, report);
  }
  if (shards.size !== expectedShards)
    throw new Error(`Expected ${expectedShards} fresh shard receipts, found ${shards.size}`);
  return { shards, environmentDigest, executionMode };
}

/** Build the manifest for one fresh main run from its downloaded shard receipts. */
export function buildRunManifest({
  directory,
  env,
  serverRoot,
  inputsFor,
  runtime,
  expectedShards,
  now = Date.now(),
}) {
  const producer = {
    repository: env.GITHUB_REPOSITORY,
    commit: env.GITHUB_SHA,
    run: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
  };
  const { shards, environmentDigest, executionMode } = readReceipts(
    directory,
    producer,
    expectedShards,
    now,
  );
  const inputs = inputsFor(environmentDigest);
  const outcomes = new Map();
  for (const report of shards.values()) {
    for (const [file, outcome] of caseOutcomes(report, serverRoot)) {
      if (outcomes.has(file)) throw new Error("File ran in two shards: " + file);
      outcomes.set(file, outcome);
    }
  }
  const entries = new Map();
  const excluded = new Map();
  for (const [file, outcome] of outcomes) {
    const input = inputs.inspect(file);
    if (outcome.failed !== 0 || outcome.passed < 1) excluded.set(file, "no-passing-cases");
    else if (!input.eligible) excluded.set(file, input.reason.split(":")[0]);
    else entries.set(file, { ...outcome, inputDigest: input.inputDigest });
  }
  const manifest = buildManifest({
    producer,
    runtime,
    shardCount: expectedShards,
    entries,
    sharedDigest: inputs.shared?.().digest,
  });
  return {
    ...manifest,
    producer,
    files: outcomes.size,
    entries: entries.size,
    excluded,
    executionMode,
  };
}

/** Publish this canonical main run's manifest. Cache outages warn; integrity problems throw. */
export async function publish(
  env,
  {
    root = NodePath.resolve(import.meta.dirname, "../../.."),
    inputs,
    expectedShards,
    runtime,
    fetchImpl,
    sleep,
    allowLoopbackHttp = false,
  } = {},
) {
  const append = (path, text) => path && NodeFS.appendFileSync(path, text);
  if (
    env.GITHUB_REPOSITORY !== canonicalRepository ||
    env.GITHUB_EVENT_NAME !== "push" ||
    env.GITHUB_REF !== "refs/heads/main"
  )
    throw new Error("Only a canonical main push publishes the server result manifest");
  const { serverInputs } = inputs ? {} : await import("./server-result-inputs.mjs");
  const built = buildRunManifest({
    directory: env.JONES_SERVER_RECEIPTS_DIR,
    env,
    serverRoot: NodePath.join(root, "apps/server"),
    inputsFor: (environmentDigest) =>
      inputs ?? serverInputs(root, { options: { environmentDigest } }),
    expectedShards,
    runtime: runtime ?? nodeRuntime(),
  });
  const summary =
    `Server result manifest: ${built.entries} of ${built.files} files reusable, ` +
    `${built.bytes.length} bytes, sha256 ${built.sha256}.`;
  console.log(summary);
  let stage = "store";
  try {
    const endpoint = env.JONES_TASK_CACHE_URL;
    if (!cleanEndpoint(endpoint, { allowLoopbackHttp }))
      throw new CacheFallback("invalid-endpoint");
    stage = "oidc";
    const oidcToken = await requestOidcToken({
      url: env.ACTIONS_ID_TOKEN_REQUEST_URL,
      requestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
      audience: trimSlash(endpoint),
      fetchImpl,
    });
    stage = "store";
    await storeManifestBytes({
      endpoint,
      oidcToken,
      identity: built.producer,
      value: built.bytes,
      fetchImpl,
      sleep,
    });
  } catch (error) {
    if (!(error instanceof CacheFallback)) throw error;
    const detail = error.detail ? ` (${error.detail})` : "";
    const message = `Manifest not published (${error.reason}). Stage ${stage}${detail}.`;
    console.log(`::warning title=Server result cache::${escapeWorkflowMessage(message)}`);
    append(env.GITHUB_OUTPUT, "published=false\n");
    append(
      env.GITHUB_STEP_SUMMARY,
      `${summary}\n\nNot published at ${stage}: \`${error.reason}\`${detail}.\n`,
    );
    return;
  }
  const name = markerName({ ...built.producer, sha256: built.sha256 });
  const directory = NodePath.join(env.RUNNER_TEMP, "server-r2-marker");
  NodeFS.mkdirSync(directory, { recursive: true });
  const path = NodePath.join(directory, "marker.json");
  NodeFS.writeFileSync(
    path,
    JSON.stringify({ schema: manifestSchema, ...built.producer, manifestSha256: built.sha256 }) +
      "\n",
  );
  append(env.GITHUB_OUTPUT, `published=true\nmarker_name=${name}\nmarker_path=${path}\n`);
  append(env.GITHUB_STEP_SUMMARY, `${summary}\n\nPublished with marker \`${name}\`.\n`);
}

function nodeRuntime() {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Match the runner used by the manifest consumer without importing Vite.
  return { node: process.version, platform: process.platform, arch: process.arch };
}

async function runCli() {
  const [, , command, flag, count] = process.argv;
  if (command === "fetch") {
    const prepared = await prepareManifest({ env: process.env, runtime: nodeRuntime() });
    NodeFS.writeFileSync(
      NodePath.join(process.env.RUNNER_TEMP, "jones-server-r2-manifest.json"),
      JSON.stringify(prepared),
      { flag: "wx", mode: 0o600 },
    );
  } else if (command === "environment") {
    NodeFS.appendFileSync(
      process.env.GITHUB_ENV,
      `JONES_SERVER_ENVIRONMENT_DIGEST=${serverEnvironmentDigest(process.env)}\n`,
    );
  } else if (command === "publish" && flag === "--expected-shards" && /^[1-9]\d*$/.test(count)) {
    await publish(process.env, { expectedShards: Number(count) });
  } else throw new Error("Expected fetch, environment or publish --expected-shards N");
}

if (
  process.argv[1] &&
  NodeURL.pathToFileURL(NodeFS.realpathSync(process.argv[1])).href === import.meta.url
) {
  // Finish evaluating this module before publish loads the inputs module that imports it.
  runCli().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
