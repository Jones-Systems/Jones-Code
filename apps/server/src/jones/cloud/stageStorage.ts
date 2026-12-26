// oxlint-disable effecttsgo/node-builtin-import -- The detached launcher and preparation worker share this store.
import { makePrivateDirectory } from "@t3tools/shared/jones/privateUpdateDirectory";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const HANDLE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-preview\.[0-9]+\.[0-9]+(?:\.[0-9]+)?$/;
const MAX_STAGES = 2;
const GIB = 1024n ** 3n;

export interface StageReservation {
  readonly handle: string;
  readonly version: string;
  readonly mode: "private" | "legacy";
}

interface StageReservationRecord extends StageReservation {
  readonly allocation?: { readonly device: string; readonly inode: string };
}

export const stageOwnerLock = (handle: string) => {
  if (!HANDLE.test(handle)) throw new Error("Invalid server update storage handle.");
  return `stage-owner-${handle}`;
};

const rootPath = (home: string) => NodePath.join(home, "runtime", "jones-stage-storage");

function allocationPath(home: string, handle: string): string {
  if (!HANDLE.test(handle)) throw new Error("Invalid server update storage handle.");
  return NodePath.join(rootPath(home), handle);
}

export const privateStagePath = (home: string, handle: string) =>
  NodePath.join(allocationPath(home, handle), "payload");

const receiptPath = (home: string, handle: string) => `${allocationPath(home, handle)}.json`;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function syncDirectory(path: string) {
  const fd = await NodeFSP.open(path, "r");
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

async function ownedDirectory(directory: string) {
  const info = await NodeFSP.lstat(directory, { bigint: true });
  if (
    !info.isDirectory() ||
    info.uid !== BigInt(process.getuid?.() ?? -1) ||
    (info.mode & 0o022n) !== 0n ||
    (await NodeFSP.realpath(directory)) !== directory
  )
    throw new Error("Server update storage contains an unknown directory. It was preserved.");
  return info;
}

async function readStageReservation(
  home: string,
  handle: string,
): Promise<StageReservationRecord | undefined> {
  const fd = await NodeFSP.open(
    receiptPath(home, handle),
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return undefined;
  });
  if (fd === undefined) return undefined;
  try {
    await ownedDirectory(rootPath(home));
    const stat = await fd.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 1024
    )
      throw new Error("Server update storage reservation has unknown ownership.");
    const data = JSON.parse(await fd.readFile("utf8")) as Record<string, unknown> | null;
    if (
      data?.schema !== 1 ||
      data.handle !== handle ||
      typeof data.version !== "string" ||
      !VERSION.test(data.version) ||
      (data.mode !== "private" && data.mode !== "legacy")
    )
      throw new Error("Server update storage reservation is invalid.");
    if (data.mode === "legacy" && data.allocation === undefined)
      return { handle, version: data.version, mode: data.mode };
    const identity = data.allocation as
      | { readonly device?: unknown; readonly inode?: unknown }
      | undefined;
    if (
      data.mode !== "private" ||
      typeof identity?.device !== "string" ||
      !/^\d+$/.test(identity.device) ||
      typeof identity.inode !== "string" ||
      !/^\d+$/.test(identity.inode)
    )
      throw new Error("Server update storage allocation has unknown identity.");
    return {
      handle,
      version: data.version,
      mode: data.mode,
      allocation: { device: identity.device, inode: identity.inode },
    };
  } finally {
    await fd.close();
  }
}

async function ownedAllocation(home: string, reservation: StageReservationRecord) {
  const info = await ownedDirectory(allocationPath(home, reservation.handle));
  if (
    reservation.allocation?.device !== info.dev.toString() ||
    reservation.allocation.inode !== info.ino.toString()
  )
    throw new Error("The private server update allocation changed. Its bytes were preserved.");
  return info;
}

/** An updater or launcher may use only the allocation created for this handle. */
export async function confirmedPrivateStagePath(home: string, handle: string, version: string) {
  const reservation = await readStageReservation(home, handle);
  if (reservation?.mode !== "private" || reservation.version !== version)
    throw new Error("Private stage has no matching storage reservation.");
  await ownedAllocation(home, reservation);
  return privateStagePath(home, handle);
}

/** Caller holds the qualified runtime lock. Unknown entries occupy admission until reconciled. */
export async function listStageReservations(home: string): Promise<StageReservation[]> {
  const directory = rootPath(home);
  const names: string[] = await ownedDirectory(directory)
    .then(() => NodeFSP.readdir(directory))
    .catch((error: unknown) => {
      if (!missing(error)) throw error;
      return [];
    });
  if (names.length > 3 * MAX_STAGES)
    throw new Error("Server update storage contains more entries than its reservation bound.");
  const handles = new Set(names.map((name) => name.replace(/\.json$/, "")));
  const reservations: StageReservation[] = [];
  for (const handle of handles) {
    const found = await readStageReservation(home, handle);
    if (found === undefined)
      throw new Error("An unowned server update payload was preserved. New downloads are paused.");
    if (names.includes(handle)) {
      if (found.mode !== "private")
        throw new Error("A legacy update reservation has an unknown private payload.");
      await ownedAllocation(home, found);
    }
    reservations.push(found);
  }
  return reservations;
}

/** Runs before the preparation worker writes any archive or expanded payload. */
export async function reserveStageStorage(
  home: string,
  cacheRoot: string,
  artifactBytes: number,
  reservation: StageReservation,
  jobDir: string,
  /** Says what holds the slots. Only the caller can read selections without an import cycle. */
  describeFull?: (held: ReadonlyArray<StageReservation>) => Promise<string>,
): Promise<void> {
  const target = receiptPath(home, reservation.handle);
  if (
    !VERSION.test(reservation.version) ||
    !Number.isSafeInteger(artifactBytes) ||
    artifactBytes < 1 ||
    artifactBytes > Number(2n * GIB)
  )
    throw new Error("Invalid server update storage request.");
  const held = (await listStageReservations(home)).filter(
    (entry) => entry.mode === reservation.mode,
  );
  if (held.length >= MAX_STAGES)
    throw new Error(
      (await describeFull?.(held)) ??
        "Both server update slots are in use, so new downloads are paused until one is free.",
    );

  await makePrivateDirectory(cacheRoot, { recursive: true });
  const runtime = NodePath.join(home, "runtime");
  const [runtimeDisk, cacheDisk, runtimeSpace, cacheSpace] = await Promise.all([
    NodeFSP.stat(runtime),
    NodeFSP.stat(cacheRoot),
    NodeFSP.statfs(runtime, { bigint: true }),
    NodeFSP.statfs(cacheRoot, { bigint: true }),
  ]);
  // Qualification bounds the unpacked payload at 2 GiB. Leave a separate reserve for the
  // running service, and count both container and extracted archive on the cache volume.
  const archive = BigInt(artifactBytes) + 2n * GIB;
  const expanded = 2n * GIB;
  const reserve = GIB / 2n;
  if (
    runtimeSpace.bavail * runtimeSpace.bsize <
      expanded + reserve + (runtimeDisk.dev === cacheDisk.dev ? archive : 0n) ||
    cacheSpace.bavail * cacheSpace.bsize < archive + reserve
  )
    throw new Error(
      "Insufficient free space to prepare another server update. The existing build was kept.",
    );

  const directory = rootPath(home);
  await makePrivateDirectory(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  await ownedDirectory(directory);
  // Job scratch is outside the reservation scan and has its own dead-worker cleanup.
  const scratch = NodePath.join(jobDir, "stage-storage-reservation.json");
  const allocation = NodePath.join(jobDir, "stage-storage-allocation");
  let record: StageReservationRecord = reservation;
  if (reservation.mode === "private") {
    await makePrivateDirectory(allocation);
    const info = await ownedDirectory(allocation);
    record = {
      ...reservation,
      allocation: { device: info.dev.toString(), inode: info.ino.toString() },
    };
  }
  const fd = await NodeFSP.open(scratch, "wx", 0o600);
  try {
    await fd.writeFile(JSON.stringify({ schema: 1, ...record }) + "\n");
    await fd.sync();
  } finally {
    await fd.close();
  }
  await NodeFSP.link(scratch, target);
  await syncDirectory(directory);
  await syncDirectory(runtime);
  if (record.mode === "private") {
    await NodeFSP.rename(allocation, allocationPath(home, reservation.handle));
    await syncDirectory(directory);
    await syncDirectory(jobDir);
  }
}

/** On a Mac this runs in Electron, whose `node:fs` shows a payload's `app.asar` as a folder. */
const payloadFileSystem = () =>
  ((process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ?? NodeFS).promises;

/** Caller proved producer release and absence of selection, replacement, or native admission. */
export async function releaseStageStorage(home: string, reservation: StageReservation) {
  const actual = await readStageReservation(home, reservation.handle);
  if (actual?.mode !== reservation.mode || actual.version !== reservation.version)
    throw new Error("The server update storage reservation changed during cleanup.");
  if (reservation.mode === "private") {
    const allocation = allocationPath(home, reservation.handle);
    const info = await ownedAllocation(home, actual).catch((error: unknown) => {
      if (!missing(error)) throw error;
      return undefined;
    });
    if (info !== undefined) {
      const fs = payloadFileSystem();
      // Never cross another filesystem. Symlinks are removed as links by rm.
      const visit = async (path: string) => {
        const entry = await fs.lstat(path, { bigint: true });
        if (entry.dev !== info.dev || entry.uid !== info.uid)
          throw new Error("Server update payload contains foreign storage. Cleanup is held.");
        if (entry.isDirectory())
          for (const child of await fs.readdir(path)) await visit(NodePath.join(path, child));
      };
      await visit(allocation);
      await fs.rm(allocation, { recursive: true });
    }
  }
  await syncDirectory(rootPath(home));
  await NodeFSP.unlink(receiptPath(home, reservation.handle));
  await syncDirectory(rootPath(home));
}
