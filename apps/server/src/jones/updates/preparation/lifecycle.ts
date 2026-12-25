// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import { makePrivateDirectory } from "@t3tools/shared/jones/privateUpdateDirectory";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  isPreparationJobId,
  readBoundedJson,
  writeDurableJson,
  type PreparationJob,
} from "./protocol.ts";
import {
  checkPreparationHistory,
  readReleaseEvidence,
  readReleasedLedger,
  releasedLedgerContains,
  stageResultStatus,
} from "./releasedLedger.ts";

type Identity = { readonly pid: number; readonly processGroup: number };
type Launch = {
  readonly schema: 1;
  readonly jobId: string;
  readonly kind: PreparationJob["kind"];
  readonly state: "spawning" | "started" | "released" | "not-started";
  readonly worker?: Identity;
};
type Effects = {
  readonly schema: 1;
  readonly jobId: string;
  readonly pid: number;
  readonly phase: "transfer" | "native-effects" | "clean";
  /** The whole DMG device node journaled after attach, when the producer identified it. */
  readonly device?: string;
};
type PreparationRelease =
  | "released"
  | "not-started"
  | "unreaped"
  | "cleanup-unconfirmed"
  | "unknown";
const LIMIT = 4096;
const missing = async (file: string): Promise<boolean> => {
  try {
    await NodeFSP.lstat(file);
    return false;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw cause;
  }
};
const identity = (value: unknown): value is Identity => {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.pid === "number" &&
    Number.isSafeInteger(r.pid) &&
    r.pid > 1 &&
    r.processGroup === r.pid
  );
};
const absent = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ESRCH";
  }
};

async function syncDirectory(directory: string): Promise<void> {
  const fd = await NodeFSP.open(directory, "r");
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

/** Only immutable release evidence may bypass the job lock. Never cache an unresolved read. */
export async function readTerminalRelease(baseDir: string, jobId: string): Promise<boolean> {
  try {
    return await readReleaseEvidence(baseDir, jobId);
  } catch {
    return false;
  }
}

export async function preparationLifecycleJobIds(baseDir: string): Promise<ReadonlyArray<string>> {
  const directory = NodePath.join(baseDir, "runtime", "jones-preparation", "lifecycle");
  const names = await NodeFSP.readdir(directory).catch((cause: unknown) => {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw cause;
  });
  const jobs = await NodeFSP.readdir(
    NodePath.join(baseDir, "runtime", "jones-preparation", "jobs"),
  ).catch((cause: unknown) => {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw cause;
  });
  return [
    ...new Set([
      ...names
        .filter((name) => name.endsWith(".json") && isPreparationJobId(name.slice(0, -5)))
        .map((name) => name.slice(0, -5)),
      ...jobs.filter(isPreparationJobId),
    ]),
  ];
}

/** Every job this home recorded: lifecycle records plus released IDs compacted into the ledger. */
export async function preparationRecordedJobIds(baseDir: string): Promise<ReadonlyArray<string>> {
  return [
    ...new Set([
      ...(await preparationLifecycleJobIds(baseDir)),
      ...(await readReleasedLedger(baseDir)),
    ]),
  ];
}

/** Lifecycle evidence outlives scratch deletion. Parent and worker have separate single-writer files. */
export function preparationLifecycle(baseDir: string, jobId: string) {
  if (!isPreparationJobId(jobId)) throw new Error("Invalid preparation lifecycle ID.");
  const directory = NodePath.join(baseDir, "runtime", "jones-preparation", "lifecycle");
  const launchFile = NodePath.join(directory, `${jobId}.json`);
  const effectFile = NodePath.join(directory, `${jobId}.effects.json`);
  const recoveryFile = NodePath.join(
    baseDir,
    "runtime",
    "jones-preparation-recovery",
    `${jobId}.json`,
  );
  const save = async (file: string, value: Launch | Effects) => {
    await makePrivateDirectory(directory, { recursive: true });
    await writeDurableJson(file, value, LIMIT);
  };
  // Order the asynchronous identity write before release, including a very short-lived child.
  let tail: Promise<unknown> = Promise.resolve();
  const ordered = <A>(operation: () => Promise<A>): Promise<A> => {
    const next = tail.then(operation);
    tail = next.catch(() => undefined);
    return next;
  };
  return {
    reserve: async (kind: PreparationJob["kind"]) => {
      // Check the launch first. Even a caller racing retirement can never see both
      // the pre-publication ledger and the post-retirement absence of the launch.
      if (!(await missing(launchFile)))
        throw Object.assign(new Error("Preparation job ID is already reserved."), {
          code: "EEXIST",
        });
      if (await releasedLedgerContains(baseDir, jobId, kind))
        throw new Error("Preparation job ID was already released.");
      await makePrivateDirectory(directory, { recursive: true });
      await writeDurableJson(
        launchFile,
        { schema: 1, jobId, kind, state: "not-started" },
        LIMIT,
        "create",
      );
      const parent = await NodeFSP.open(NodePath.dirname(directory), "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
      // This capability exists only after the exclusive reservation is durable. Its caller owns
      // the job lock throughout launch and release; a released ID can never be reserved again.
      const launch = (state: "spawning" | "started" | "not-started", worker?: Identity) =>
        ordered(async () => {
          const current = (await readBoundedJson(launchFile, LIMIT)) as Launch;
          if (
            current.schema !== 1 ||
            current.jobId !== jobId ||
            current.kind !== kind ||
            !["not-started", "spawning", "started"].includes(current.state)
          )
            throw new Error("Preparation launch evidence cannot be replaced.");
          await save(launchFile, {
            schema: 1,
            jobId,
            kind,
            state,
            ...(worker === undefined ? {} : { worker }),
          });
        });
      return {
        spawning: () => launch("spawning"),
        started: (worker: Identity) => launch("started", worker),
        notStarted: () => launch("not-started"),
      };
    },
    effects: (pid: number, phase: Effects["phase"], device?: string) =>
      save(effectFile, {
        schema: 1,
        jobId,
        pid,
        phase,
        ...(phase === "native-effects" && device !== undefined && /^\/dev\/disk[0-9]+$/.test(device)
          ? { device }
          : {}),
      }),
    release: (
      gone: (worker: Identity) => boolean = (worker) =>
        absent(worker.pid) && absent(-worker.processGroup),
    ): Promise<PreparationRelease> =>
      ordered(async () => {
        try {
          await checkPreparationHistory(baseDir);
          if (await missing(launchFile))
            return (await readTerminalRelease(baseDir, jobId)) ? "released" : "unknown";
          const raw = (await readBoundedJson(launchFile, LIMIT)) as Launch;
          if (
            raw.schema !== 1 ||
            !(await missing(launchFile + ".partial")) ||
            !(await missing(effectFile + ".partial")) ||
            raw.jobId !== jobId ||
            !["stage", "verify", "verify-runtime", "sweep"].includes(raw.kind)
          )
            return "unknown";
          if (raw.state === "not-started") {
            // Only the job-lock owner can use a reservation as proof. Even incomplete
            // worker or recovery evidence conflicts with the pre-spawn state.
            return Object.keys(raw).length === 4 &&
              raw.worker === undefined &&
              (await missing(effectFile)) &&
              (await missing(recoveryFile)) &&
              (raw.kind !== "stage" || (await stageResultStatus(baseDir, jobId)) === "absent")
              ? "not-started"
              : "unknown";
          }
          if (raw.state === "released")
            return (await readTerminalRelease(baseDir, jobId)) ? "released" : "unknown";
          if (raw.state !== "spawning" && raw.state !== "started") return "unknown";
          if (raw.state === "started" ? !identity(raw.worker) : raw.worker !== undefined)
            return "unknown";
          const effects = (await missing(effectFile))
            ? undefined
            : ((await readBoundedJson(effectFile, LIMIT)) as Effects);
          const boundEffects =
            effects?.schema === 1 &&
            effects.jobId === jobId &&
            identity({ pid: effects.pid, processGroup: effects.pid })
              ? effects
              : undefined;
          const worker = identity(raw.worker)
            ? raw.worker
            : boundEffects === undefined
              ? undefined
              : { pid: boundEffects.pid, processGroup: boundEffects.pid };
          if (
            worker === undefined ||
            (effects !== undefined && boundEffects === undefined) ||
            (boundEffects !== undefined && boundEffects.pid !== worker.pid)
          )
            return "unknown";
          if (!gone(worker)) return "unreaped";
          // A worker journals "transfer" before it does anything else. One that died without a
          // journal, such as a download stopped while it was starting, left nothing to clean up.
          if (
            boundEffects !== undefined &&
            (!["transfer", "clean"].includes(boundEffects.phase) ||
              Object.keys(boundEffects).length !== 4)
          )
            return "cleanup-unconfirmed";
          // Recovery writes its proof before replacing the launch under this same job lock.
          // Only recovery may finish that transition, even if an older safe journal resurfaces.
          if (!(await missing(recoveryFile))) return "unknown";
          if (raw.kind === "stage" && (await stageResultStatus(baseDir, jobId)) === "held")
            return "cleanup-unconfirmed";
          // The worker may have exited after publishing its effects but before syncing the rename.
          await syncDirectory(directory);
          // Only the parent/job-lock owner calls release after the entire captured group is absent.
          await save(launchFile, { schema: 1, jobId, kind: raw.kind, state: "released", worker });
          return "released";
        } catch {
          return "unknown";
        }
      }),
  };
}
