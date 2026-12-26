// oxlint-disable effecttsgo/node-builtin-import -- Read-only evidence from the owning host's native update runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import {
  JonesOperationId,
  type JonesOperationReceipt,
} from "@t3tools/contracts/jones/jonesOperations";
import {
  JonesPreparationJobDiagnostic,
  projectInstallDiagnostics,
  safeInstallDiagnosticText,
} from "@t3tools/contracts/jones/jonesUpdateDiagnostics";
import { createOperationLedger } from "./operations/ledger.ts";
import {
  decodePreparationRequest,
  decodePreparationResult,
  isPreparationJobId,
  preparationJobsDirectory,
  PREPARATION_LIMITS,
  readBoundedJson,
  REQUEST_FILE,
  RESULT_FILE,
} from "./preparation/protocol.ts";

/** Check parent directories as well as the file itself before following an evidence path. */
export async function evidenceDirectory(baseDir: string, ...parts: string[]) {
  let directory = baseDir;
  for (const part of ["runtime", ...parts]) {
    directory = NodePath.join(directory, part);
    const stat = await NodeFSP.lstat(directory).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return null;
      throw cause;
    });
    if (stat === null) return false;
    if (
      !stat.isDirectory() ||
      (stat.mode & 0o022) !== 0 ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())
    )
      throw new Error("The update evidence directory is not owner-controlled.");
  }
  return true;
}

const isOperationId = Schema.is(JonesOperationId);
const jsonId = (name: string) => (name.endsWith(".json") ? name.slice(0, -5) : "");

/** Scan metadata only and retain a bounded set of candidate payloads. */
async function newest(
  directory: string,
  select: (name: string) => string | undefined,
  limit: number,
) {
  const entries = await NodeFSP.opendir(directory);
  const kept: { id: string; at: number }[] = [];
  for await (const entry of entries) {
    if (!entry.isFile() && !entry.isDirectory()) continue;
    const id = select(entry.name);
    if (id === undefined) continue;
    const stat = await NodeFSP.lstat(NodePath.join(directory, entry.name)).catch(() => undefined);
    if (stat === undefined) continue;
    kept.push({ id, at: stat.mtimeMs });
    kept.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
    if (kept.length > limit) kept.pop();
  }
  return kept;
}

export async function readRetainedOperations(baseDir: string, exact?: string) {
  if (!(await evidenceDirectory(baseDir, "jones-operations"))) return [];
  const ledger = createOperationLedger(baseDir);
  if (exact !== undefined) {
    const receipt = await ledger.readRetained(exact);
    return receipt === null ? [] : [receipt];
  }
  const candidates = await newest(
    NodePath.join(baseDir, "runtime", "jones-operations"),
    (name) => {
      const id = jsonId(name);
      return isOperationId(id) ? id : undefined;
    },
    20,
  );
  const receipts: JonesOperationReceipt[] = [];
  for (const { id } of candidates) {
    const receipt = await ledger.readRetained(id).catch(() => null);
    if (receipt !== null) receipts.push(receipt);
  }
  return receipts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 10);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function bound(value: unknown, id: string) {
  const raw = record(value);
  return raw?.schema === 1 && raw.jobId === id ? raw : undefined;
}

const kinds = new Set(["stage", "verify", "verify-runtime", "sweep"]);
const lifecycleStates = new Set(["spawning", "started", "released", "not-started"]);
const effectsPhases = new Set(["transfer", "native-effects", "clean"]);
const deviceNode = (value: unknown) =>
  typeof value === "string" && /^\/dev\/disk\d+$/.test(value) ? value : undefined;

const safeRead = (dir: string, file: string, limit: number) =>
  readBoundedJson(NodePath.join(dir, file), limit).catch(() => undefined);

function workerAlive(pid: number, probe: (pid: number, signal: 0) => void) {
  try {
    probe(pid, 0);
    return true;
  } catch (cause) {
    // EPERM proves a process exists. A different probe error leaves its presence unknown.
    switch ((cause as NodeJS.ErrnoException).code) {
      case "ESRCH":
        return false;
      case "EPERM":
        return true;
      default:
        return null;
    }
  }
}

async function preparationJob(
  baseDir: string,
  id: string,
  folders: {
    readonly jobs: string | undefined;
    readonly lifecycle: string | undefined;
    readonly recoveries: string | undefined;
  },
  probe: (pid: number, signal: 0) => void,
) {
  const jobDir = NodePath.join(preparationJobsDirectory(baseDir), id);
  const hasJob =
    folders.jobs !== undefined &&
    (await evidenceDirectory(baseDir, "jones-preparation", "jobs", id).catch(() => false));
  const [rawRequest, rawResult, launch, journal, proof] = await Promise.all([
    hasJob ? safeRead(jobDir, REQUEST_FILE, PREPARATION_LIMITS.requestBytes) : undefined,
    hasJob ? safeRead(jobDir, RESULT_FILE, PREPARATION_LIMITS.resultBytes) : undefined,
    folders.lifecycle === undefined
      ? undefined
      : safeRead(folders.lifecycle, `${id}.json`, 4096).then((value) => bound(value, id)),
    folders.lifecycle === undefined
      ? undefined
      : safeRead(folders.lifecycle, `${id}.effects.json`, 4096).then((value) => bound(value, id)),
    folders.recoveries === undefined
      ? undefined
      : safeRead(folders.recoveries, `${id}.json`, 1 << 20).then(record),
  ]);
  const request = decodePreparationRequest(rawRequest, jobDir);
  const launchKind = launch?.kind;
  const kind =
    request?.job.kind ??
    (typeof launchKind === "string" && kinds.has(launchKind)
      ? (launchKind as NonNullable<JonesPreparationJobDiagnostic["kind"]>)
      : undefined);
  const result = kind === undefined ? undefined : decodePreparationResult(rawResult, id, kind);
  const worker = record(launch?.worker);
  const pid = worker?.pid;
  const validPid =
    typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1 && worker?.processGroup === pid;
  const launchState = launch?.state;
  const phase = journal?.phase;
  const orphan = record(proof?.orphanedAttachment);
  // The proof's original lifecycle is the binding to the selected job. Its inventory is private.
  const original = record(proof?.original);
  const recovery =
    proof?.schema === 1 && bound(original?.lifecycle, id) !== undefined
      ? projectInstallDiagnostics(SchemaRecovery, {
          recovery: {
            disposition: proof.disposition,
            planSha256: proof.planSha256,
            releasedSha256: proof.releasedSha256,
            proofSha256: proof.proofSha256,
            ...(deviceNode(orphan?.device) !== undefined && Array.isArray(orphan?.entities)
              ? {
                  orphanedAttachment: {
                    device: orphan.device,
                    entityCount: orphan.entities.length,
                  },
                }
              : {}),
          },
        })?.recovery
      : undefined;
  return projectInstallDiagnostics(JonesPreparationJobDiagnostic, {
    jobId: id,
    kind,
    protocol: request?.protocol ?? result?.protocol,
    deadlineMs: request?.deadlineMs,
    processGroup: request?.processGroup,
    host: request !== undefined && "host" in request.job ? request.job.host : undefined,
    activeVersion:
      request === undefined
        ? undefined
        : "activeVersion" in request.job
          ? request.job.activeVersion
          : "version" in request.job
            ? request.job.version
            : undefined,
    requestPresent:
      hasJob &&
      (
        await NodeFSP.lstat(NodePath.join(jobDir, REQUEST_FILE)).catch(() => undefined)
      )?.isFile() === true,
    result:
      result === undefined
        ? undefined
        : result.ok
          ? { ok: true, outcomeKind: result.outcome.kind }
          : {
              ok: false,
              error: {
                name: safeInstallDiagnosticText(result.error.name).slice(0, 80),
                reason:
                  result.error.reason === undefined
                    ? undefined
                    : safeInstallDiagnosticText(result.error.reason).slice(0, 80),
                message: safeInstallDiagnosticText(result.error.message).slice(0, 240),
              },
            },
    lifecycle:
      typeof launchState === "string" && lifecycleStates.has(launchState)
        ? {
            state: launchState,
            worker: validPid
              ? { pid, processGroup: pid, alive: workerAlive(pid, probe) }
              : undefined,
          }
        : undefined,
    effects:
      typeof phase === "string" && effectsPhases.has(phase) && (!validPid || journal?.pid === pid)
        ? { phase, device: deviceNode(journal?.device) }
        : undefined,
    recovery,
  });
}

const SchemaRecovery = JonesPreparationJobDiagnostic.mapFields(({ recovery }) => ({ recovery }));

export async function readPreparationJobs(
  baseDir: string,
  jobIds: readonly string[],
  probe: (pid: number, signal: 0) => void = process.kill,
) {
  const runtime = NodePath.join(baseDir, "runtime");
  const jobs = (await evidenceDirectory(baseDir, "jones-preparation", "jobs"))
    ? preparationJobsDirectory(baseDir)
    : undefined;
  const lifecycle = (await evidenceDirectory(baseDir, "jones-preparation", "lifecycle"))
    ? NodePath.join(runtime, "jones-preparation", "lifecycle")
    : undefined;
  const recoveries = (await evidenceDirectory(baseDir, "jones-preparation-recovery"))
    ? NodePath.join(runtime, "jones-preparation-recovery")
    : undefined;
  const from = (directory: string | undefined, key: (name: string) => string) =>
    directory === undefined
      ? []
      : newest(
          directory,
          (name) => {
            const id = key(name);
            return isPreparationJobId(id) ? id : undefined;
          },
          5,
        );
  const latest = [
    ...(await from(jobs, (name) => name)),
    ...(await from(lifecycle, jsonId)),
    ...(await from(recoveries, jsonId)),
  ]
    .sort((a, b) => b.at - a.at)
    .map(({ id }) => id);
  const ids = [...new Set([...jobIds.filter(isPreparationJobId), ...latest])].slice(0, 5);
  const evidence = await Promise.all(
    ids.map((id) => preparationJob(baseDir, id, { jobs, lifecycle, recoveries }, probe)),
  );
  return evidence.filter((item) => item !== undefined);
}
