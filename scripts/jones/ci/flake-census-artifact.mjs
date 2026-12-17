import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import { normalizeSignature } from "./flake-census-classify.mjs";
import { SCHEMA_V1, SCHEMA_V2 } from "./test-receipt.cjs";

export const archiveLimit = 4 * 1024 * 1024;
const entryLimit = 16 * 1024 * 1024;
const endRecord = 0x06054b50;
const centralHeader = 0x02014b50;
const localHeader = 0x04034b50;

// GitHub returns ZIPs. Read only named JSON members, with bounds on compressed
// and expanded bytes. Nothing from the archive is written to the filesystem.
export function readArtifactEntries(zip, names) {
  const entries = new Map();
  if (zip.length > archiveLimit) throw new Error("Case artifact exceeds the archive limit");
  let end = zip.length - 22;
  for (; end >= Math.max(0, zip.length - 22 - 65535); end -= 1) {
    if (zip.readUInt32LE(end) === endRecord && end + 22 + zip.readUInt16LE(end + 20) === zip.length)
      break;
  }
  if (end < Math.max(0, zip.length - 22 - 65535)) throw new Error("Missing ZIP directory");
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > end || zip.readUInt32LE(offset) !== centralHeader) {
      throw new Error("Invalid ZIP directory");
    }
    const method = zip.readUInt16LE(offset + 10);
    const compressed = zip.readUInt32LE(offset + 20);
    const size = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28);
    const local = zip.readUInt32LE(offset + 42);
    const nameOffset = offset + 46;
    const name = zip.toString("utf8", nameOffset, nameOffset + nameLength);
    offset =
      nameOffset + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
    if (offset > end) throw new Error("Invalid ZIP entry length");
    if (!names.includes(name)) continue;
    if (
      entries.has(name) ||
      size > entryLimit ||
      local + 30 > end ||
      zip.readUInt32LE(local) !== localHeader
    ) {
      throw new Error("Invalid or oversized ZIP member");
    }
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    if (start + compressed > end) throw new Error("Invalid ZIP member length");
    const bytes = zip.subarray(start, start + compressed);
    if (method !== 0 && method !== 8) throw new Error("Unsupported ZIP compression");
    const expanded =
      method === 0 ? bytes : NodeZlib.inflateRawSync(bytes, { maxOutputLength: entryLimit });
    if (expanded.length !== size) throw new Error("Incorrect ZIP member size");
    entries.set(name, expanded);
  }
  return entries;
}

export function parseArtifactName(artifact) {
  const match = /^test-cases-([\w-]+)-a([1-9]\d*)-s(\d+)$/.exec(artifact.name);
  return match
    ? { ...artifact, job: match[1], attempt: Number(match[2]), shard: Number(match[3]) }
    : null;
}

function fileName(raw, repo) {
  const path = raw.replaceAll("\\", "/");
  const repoName = repo.split("/")[1];
  const runnerRoot = `/work/${repoName}/${repoName}/`;
  const root = path.indexOf(runnerRoot);
  if (root !== -1) return path.slice(root + runnerRoot.length);
  return path.replace(/^\.\//, "");
}

export function parseCaseArtifact(zip, { repo, run, artifact, laterExecution }) {
  const entries = readArtifactEntries(zip, ["test-results.json", "test-receipt.json"]);
  const raw = entries.get("test-results.json");
  if (!raw) return { unknown: "no-test-case-output" };
  const receipt = JSON.parse(entries.get("test-receipt.json") ?? "null");
  if (
    ![SCHEMA_V1, SCHEMA_V2].includes(receipt?.schema) ||
    receipt.repository?.toLowerCase() !== repo.toLowerCase() ||
    String(receipt.run) !== String(run.id) ||
    Number(receipt.attempt) !== artifact.attempt ||
    receipt.job !== artifact.job ||
    !/^[a-f0-9]{40}$/.test(receipt.commit) ||
    NodeCrypto.createHash("sha256").update(raw).digest("hex") !== receipt.reportSha256
  ) {
    return { unknown: "unverified-test-receipt" };
  }
  const report = JSON.parse(raw);
  if (!Array.isArray(report.testResults)) return { unknown: "invalid-test-case-output" };

  const identity = {
    runId: run.id,
    sha: receipt.commit,
    main: run.main,
    url: `${run.url}/attempts/${artifact.attempt}`,
    job: artifact.job,
    shard: artifact.shard,
    attempt: artifact.attempt,
  };
  const needsFreshProof = receipt.command?.includes("server-result-cache.mjs");
  const failed = [];
  const passed = new Set();
  for (const module of report.testResults) {
    if (typeof module.name !== "string" || !Array.isArray(module.assertionResults)) continue;
    const file = fileName(module.name, repo);
    const production = laterExecution?.files?.[file.replace(/^apps\/server\//, "")];
    const fresh =
      (typeof receipt.command === "string" && Boolean(receipt.command) && !needsFreshProof) ||
      (production?.execution === "fresh" &&
        String(production.producer?.run) === String(run.id) &&
        Number(production.producer?.attempt) === artifact.attempt &&
        production.producer?.commit === receipt.eventCommit);
    for (const test of module.assertionResults) {
      const testName = test.fullName || test.title;
      if (typeof testName !== "string" || !testName) continue;
      if (test.status === "failed") {
        const signature = normalizeSignature(
          test.failureMessages?.find((message) => typeof message === "string" && message.trim()),
        );
        failed.push({ ...identity, file, testName, signature });
      }
      if (test.status === "passed" && fresh && ["success", "failure"].includes(receipt.outcome)) {
        passed.add(JSON.stringify([file, testName]));
      }
    }
  }
  return { ...identity, failed, passed, needsFreshProof };
}

export function unchangedFilesEvidence(comparison) {
  if (
    !["ahead", "identical"].includes(comparison.status) ||
    !Array.isArray(comparison.files) ||
    comparison.files.length >= 300
  ) {
    return null;
  }
  return new Set(
    comparison.files.flatMap(({ filename, previous_filename }) =>
      previous_filename ? [filename, previous_filename] : [filename],
    ),
  );
}
