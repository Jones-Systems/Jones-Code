// @effect-diagnostics nodeBuiltinImport:off
import { makePrivateDirectory } from "@t3tools/shared/jones/privateUpdateDirectory";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  isPreparationJobId,
  readBoundedJson,
  writeDurableJson,
  type PreparationJob,
} from "./protocol.ts";
import { compactedRelease, readReleasedLedger, releasedLedgerContains } from "./releasedLedger.ts";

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
  if (!isPreparationJobId(jobId)) return false;
  const file = NodePath.join(baseDir, "runtime", "jones-preparation", "lifecycle", `${jobId}.json`);
  try {
    // NONBLOCK also prevents a substituted FIFO from blocking before fstat rejects it.
    const fd = await NodeFSP.open(
      file,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    try {
      const stat = await fd.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        (stat.mode & 0o022) !== 0 ||
        stat.size > LIMIT ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid())
      )
        return false;
      const bytes = Buffer.alloc(LIMIT + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = await fd.read(bytes, length, bytes.length - length, length);
        if (read.bytesRead === 0) break;
        length += read.bytesRead;
      }
      if (length > LIMIT) return false;
      const raw: unknown = JSON.parse(bytes.subarray(0, length).toString("utf8"));
      if (typeof raw !== "object" || raw === null) return false;
      const r = raw as Record<string, unknown>;
      if (
        r.schema !== 1 ||
        r.jobId !== jobId ||
        !["stage", "verify", "verify-runtime", "sweep"].includes(r.kind as string) ||
        r.state !== "released" ||
        !identity(r.worker)
      )
        return false;
      // A visible rename is only evidence after a successful parent-directory sync.
      await syncDirectory(NodePath.dirname(file));
      const selected = await NodeFSP.lstat(file);
      return (
        selected.dev === stat.dev &&
        selected.ino === stat.ino &&
        selected.size === stat.size &&
        selected.mtimeMs === stat.mtimeMs &&
        selected.ctimeMs === stat.ctimeMs
      );
    } finally {
      await fd.close();
    }
  } catch (cause) {
    // A compacted tombstone's ID is retained by the durable released ledger instead.
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") return false;
    return await compactedRelease(baseDir, jobId).catch(() => false);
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
      if (await releasedLedgerContains(baseDir, jobId))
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
          if (await missing(launchFile))
            return (await compactedRelease(baseDir, jobId)) ? "released" : "unknown";
          const raw = (await readBoundedJson(launchFile, LIMIT)) as Launch;
          if (
            raw.schema !== 1 ||
            raw.jobId !== jobId ||
            !["stage", "verify", "verify-runtime", "sweep"].includes(raw.kind)
          )
            return "unknown";
          if (raw.state === "not-started") {
            // Only the job-lock owner can use a reservation as proof. A worker identity
            // or even an incomplete effect record conflicts with the pre-spawn state.
            return raw.worker === undefined &&
              (await missing(effectFile)) &&
              (await missing(`${effectFile}.partial`))
              ? "not-started"
              : "unknown";
          }
          if (raw.state === "released")
            return (await readTerminalRelease(baseDir, jobId)) ? "released" : "unknown";
          if (raw.state !== "spawning" && raw.state !== "started") return "unknown";
          const effects = (await readBoundedJson(effectFile, LIMIT).catch(() => undefined)) as
            | Effects
            | undefined;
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
            (boundEffects !== undefined && boundEffects.pid !== worker.pid)
          )
            return "unknown";
          if (!gone(worker)) return "unreaped";
          if (
            raw.kind === "stage" &&
            (boundEffects === undefined || !["transfer", "clean"].includes(boundEffects.phase))
          )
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
