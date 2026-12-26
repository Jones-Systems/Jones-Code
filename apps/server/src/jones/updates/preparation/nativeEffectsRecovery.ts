/* oxlint-disable t3code/no-global-process-runtime -- Standalone maintenance uses captured native host and process identity. */
// oxlint-disable effecttsgo/node-builtin-import -- Standalone native maintenance boundary.
import { makePrivateDirectory } from "@t3tools/shared/jones/privateUpdateDirectory";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { readJonesBuildSource } from "@t3tools/contracts/jones/fleet-updates";
import type { JonesOperationReceipt } from "@t3tools/contracts/jones/jonesOperations";
import {
  jonesCandidateHandle,
  requireJonesStageDirectory,
  validateJonesStagedArtifact,
} from "@t3tools/shared/jones/jonesActions";
import packageJson from "../../../../package.json" with { type: "json" };

const HASH = /^[a-f0-9]{64}$/;
const LIMIT = 1024 * 1024;
const COMMAND = "__jones-reconcile-preparation";
const ALLOW_MOUNTED_DETACH = "--allow-mounted-detach";
const INVENTORY_BUDGET_MS = 25_000;
// Earlier builds whose producers used the fixed, read-only, whole-image attachment contract below.
// The running build qualifies its own stamped source separately; see `qualifiedProducer`.
const QUALIFIED_PRODUCER_SOURCES = new Set([
  "317c4df82c77d06922a6723e318e09b0de20ff99",
  "8dd90ff9e3d41e7ba9ac1c81bceb4f973734314b",
  "245409b7feefd2509b12f2fb7e48e6ec5e8d0b50",
  "47cad979dcb769e511581e6de9e1aa5be99fd461",
  "4608edef6a51733b275a6ccfb5d7bb5f028c78ed",
  "db27743d342b3b25c1e64bb5d2f85ca084d26a62",
  "24a8fddb1adcc0eac2785394218253621bc26727",
  "02f2dc63e2b216dbf5f9033afec52de380b02585",
  "7c92ecf0944474e96e823dcc357b4188be82b47c",
  "16d685c4c81f6b90aa098659e369eb0fa1a89e09",
  "48c7f1f408a1aa61aca33f4deed55162486ed9c9",
]);
/** The build-job stamp, inlined at bundle time. Unstamped development builds have none. */
const BUILD_SOURCE = readJonesBuildSource(packageJson)?.sha;
// The six original stage-request fields, plus the optional storage mode added by later
// producers. Storage reservations are released by the sweep only after this job is released.
const STAGE_REQUEST_KEYS = ["activeVersion", "cacheRoot", "candidate", "dbPath", "host", "kind"];
const STAGE_REQUEST_KEYS_WITH_STORAGE = [...STAGE_REQUEST_KEYS, "storage"].sort();
const HELD_MOUNT_PREFIX = "DMG mount ownership needs reconciliation at ";
const reportsHeldMount = (message: string) => message.startsWith(HELD_MOUNT_PREFIX);

/**
 * The held geometry this recovery proves disjoint. The running build shares one commit with
 * its producer, `extractQualifiedDarwinRuntime`, so it can recover holds from its own source.
 * A parity test drives that producer into this held state; it must fail if they diverge.
 */
export const NATIVE_EFFECTS_PRODUCER_CONTRACT = {
  command: "/usr/bin/hdiutil",
  attachArguments: (mountPath: string, payload: string) => [
    "attach",
    "-readonly",
    "-nobrowse",
    "-noautoopen",
    "-mountpoint",
    mountPath,
    payload,
  ],
  /** `<baseDir>/runtime/.jones-dmg-mount-<suffix>/volume`, the retained mount point. */
  ownsMountPath: (runtime: string, mountPath: string) => {
    const owner = NodePath.dirname(mountPath);
    return (
      NodePath.dirname(owner) === runtime &&
      /^\.jones-dmg-mount-[a-zA-Z0-9]+$/.test(NodePath.basename(owner)) &&
      NodePath.basename(mountPath) === "volume"
    );
  },
  // A bounded worker message can report the hold but truncate the path needed for recovery.
  reportsHeldMount,
  /** The mount path named by the producer's `busy` refusal, if that refusal is the held one. */
  heldMountPath: (message: string) =>
    reportsHeldMount(message)
      ? /^(.+); its directory was retained\.(?: |$)/.exec(
          message.slice(HELD_MOUNT_PREFIX.length),
        )?.[1]
      : undefined,
} as const;

/** A listed earlier producer, or this exact build when it carries a valid source stamp. */
const qualifiedProducer = (source: string, buildSource: string | undefined) =>
  QUALIFIED_PRODUCER_SOURCES.has(source) || (buildSource !== undefined && source === buildSource);
const digest = (value: string | Buffer) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");
const fail = (): never => {
  throw new Error("Native preparation recovery is unproved.");
};
const record = (value: unknown): Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fail();
  return value as Record<string, unknown>;
};
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const absolute = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 4096 &&
  NodePath.isAbsolute(value) &&
  NodePath.resolve(value) === value;

export interface NativeEffectsRecoveryRequest {
  readonly schema: 1;
  readonly baseDir: string;
  readonly jobId: string;
  readonly worker: { readonly pid: number; readonly processGroup: number };
  readonly mountPath: string;
  readonly expected: {
    readonly request: string;
    readonly result: string;
    readonly lifecycle: string;
    readonly effects: string;
    readonly index: string;
    readonly receipt: string;
    readonly payload: string;
    readonly archive: string;
  };
}

function decode(
  value: unknown,
  isPreparationJobId: (id: string) => boolean,
): NativeEffectsRecoveryRequest {
  const r = record(value);
  const worker = record(r.worker);
  const expected = record(r.expected);
  if (
    r.schema !== 1 ||
    !absolute(r.baseDir) ||
    typeof r.jobId !== "string" ||
    !isPreparationJobId(r.jobId) ||
    !positive(worker.pid) ||
    worker.pid <= 1 ||
    worker.processGroup !== worker.pid ||
    !absolute(r.mountPath) ||
    !["request", "result", "lifecycle", "effects", "index", "receipt", "payload", "archive"].every(
      (key) => typeof expected[key] === "string" && HASH.test(expected[key] as string),
    )
  )
    return fail();
  return r as unknown as NativeEffectsRecoveryRequest;
}

async function directory(
  path: string,
  kind: "private" | "shared-ancestor" | { readonly mountedOver: number } = "private",
): Promise<NodeFS.Stats> {
  const stat = await NodeFSP.lstat(path);
  // An inventoried volume exposes its filesystem root through the private parent.
  const mountedRoot = typeof kind === "object" && stat.dev !== kind.mountedOver;
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (!mountedRoot &&
      ((stat.mode & (kind === "shared-ancestor" ? 0o022 : 0o077)) !== 0 ||
        stat.uid !== process.getuid?.())) ||
    (await NodeFSP.realpath(path)) !== path
  )
    return fail();
  return stat;
}

const recordIdentity = (stat: NodeFS.Stats) => [
  stat.dev,
  stat.ino,
  stat.nlink,
  stat.size,
  stat.mtimeMs,
  stat.ctimeMs,
];

async function read(file: string, limit = LIMIT, maxLinks = 1) {
  await directory(NodePath.dirname(file));
  const fd = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const before = await fd.stat();
    if (
      !before.isFile() ||
      before.nlink < 1 ||
      before.nlink > maxLinks ||
      before.size < 1 ||
      before.size > limit ||
      (before.mode & 0o077) !== 0 ||
      before.uid !== process.getuid?.()
    )
      return fail();
    const bytes = Buffer.alloc(before.size);
    const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
    const after = await fd.stat();
    if (
      bytesRead !== before.size ||
      JSON.stringify(recordIdentity(before)) !== JSON.stringify(recordIdentity(after))
    )
      return fail();
    return {
      value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown,
      sha256: digest(bytes),
      identity: recordIdentity(before),
    };
  } finally {
    await fd.close();
  }
}

/** Recovery deliberately leaves the original native journal. Bind it and the release to the same durable proof. */
export async function verifiedNativeRelease(baseDir: string, jobId: string, pid: number) {
  const { isPreparationJobId } = await import("./protocol.ts");
  const runtime = NodePath.join(baseDir, "runtime");
  const prefix = NodePath.join(runtime, "jones-preparation", "lifecycle", jobId);
  const proof = NodePath.join(runtime, "jones-preparation-recovery", jobId + ".json");
  const { proofSha256, ...evidence } = record((await read(proof)).value);
  const input = decode(evidence.input, isPreparationJobId);
  const effects = await read(prefix + ".effects.json", 4096);
  const journal = record(effects.value);
  return (
    evidence.schema === 1 &&
    evidence.disposition === "native-effects-disjoint" &&
    input.baseDir === baseDir &&
    input.jobId === jobId &&
    input.worker.pid === pid &&
    NATIVE_EFFECTS_PRODUCER_CONTRACT.ownsMountPath(runtime, input.mountPath) &&
    evidence.planSha256 === digest(JSON.stringify(input)) &&
    proofSha256 === digest(JSON.stringify(evidence)) &&
    evidence.releasedSha256 === (await read(prefix + ".json", 4096)).sha256 &&
    input.expected.effects === effects.sha256 &&
    journal.schema === 1 &&
    journal.jobId === jobId &&
    journal.pid === pid &&
    journal.phase === "native-effects"
  );
}

const absent = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
};

async function command(
  executable: string,
  args: readonly string[],
  stdin?: string,
  timeout = 30_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      executable,
      [...args],
      {
        encoding: "buffer",
        timeout,
        maxBuffer: 8 * LIMIT,
        killSignal: "SIGKILL",
      },
      (error, stdout) => {
        if (error !== null) {
          reject(new Error("Native inventory command failed."));
          return;
        }
        try {
          resolve(new TextDecoder("utf-8", { fatal: true }).decode(stdout));
        } catch {
          reject(new Error("Native inventory encoding is invalid."));
        }
      },
    );
    child.stdin?.on("error", () => child.kill("SIGKILL"));
    child.stdin?.end(stdin);
  });
}

async function plist(
  executable: string,
  args: readonly string[],
  timeout?: () => number,
): Promise<unknown> {
  const xml = await command(executable, args, undefined, timeout?.());
  return JSON.parse(
    await command("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], xml, timeout?.()),
  ) as unknown;
}

async function detachImage(device: string, timeoutMs: number): Promise<void> {
  await command("/usr/bin/hdiutil", ["detach", device], undefined, timeoutMs);
}

async function unmountImage(mountPath: string, timeoutMs: number): Promise<void> {
  await command("/usr/bin/hdiutil", ["unmount", mountPath], undefined, timeoutMs);
}

export interface NativeEffectsRecoveryDependencies {
  readonly platform?: string;
  readonly architecture?: string;
  readonly absent?: (pid: number) => boolean;
  readonly plist?: typeof plist;
  /** Ordinary unmount of the exact retained mount path. */
  readonly unmount?: typeof unmountImage;
  /** Ordinary (never forced) detach of one exact whole device. */
  readonly detach?: (device: string, timeoutMs: number) => Promise<void>;
  readonly validateArtifact?: typeof validateJonesStagedArtifact;
  /** Overrides this build's stamped source; `null` models an unstamped build. */
  readonly buildSource?: string | null;
  readonly syncFile?: (file: string, descriptor: NodeFSP.FileHandle) => Promise<void>;
  readonly syncLifecycleDirectory?: (directory: string) => Promise<void>;
  readonly beforeApply?: (attachmentState: HeldPreparationCleanup["attachmentState"]) => void;
  readonly checkpoint?: (
    phase: "proof-durable" | "release-prepared" | "release-durable",
  ) => Promise<void>;
}

async function syncDirectory(path: string) {
  const fd = await NodeFSP.open(path, "r");
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

async function createProof(
  file: string,
  value: unknown,
  syncFile: NonNullable<NativeEffectsRecoveryDependencies["syncFile"]>,
) {
  const bytes = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(bytes) > LIMIT) return fail();
  let created: NodeFSP.FileHandle | undefined;
  try {
    created = await NodeFSP.open(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return fail();
  }
  if (created !== undefined) {
    try {
      await created.writeFile(bytes).catch(async (error: unknown) => {
        // Half a proof, such as on a full disk, can never match, so no retry could get past it.
        await NodeFSP.unlink(file);
        throw error;
      });
      await syncFile(file, created);
    } finally {
      await created.close();
    }
  } else {
    const retained = await read(file);
    if (retained.sha256 !== digest(bytes)) return fail();
    const descriptor = await NodeFSP.open(
      file,
      NodeFS.constants.O_RDWR | NodeFS.constants.O_NOFOLLOW,
    );
    try {
      const expectedIdentity = JSON.stringify(retained.identity);
      const matches = (stat: NodeFS.Stats) =>
        stat.isFile() &&
        stat.uid === process.getuid?.() &&
        (stat.mode & 0o077) === 0 &&
        JSON.stringify(recordIdentity(stat)) === expectedIdentity;
      if (!matches(await descriptor.stat())) return fail();
      // Readable bytes can survive a failed sync; retry must make this exact inode durable.
      await syncFile(file, descriptor);
      if (!matches(await descriptor.stat()) || !matches(await NodeFSP.lstat(file))) return fail();
      await directory(NodePath.dirname(file));
    } finally {
      await descriptor.close();
    }
  }
  await syncDirectory(NodePath.dirname(file));
}

/** Maintenance proves disjoint geometry; it never claims that the worker cleaned native effects. */
export async function recoverNativeEffects(
  value: unknown,
  mode: "inspect" | "apply" | "read-release",
  expectedProof?: string,
  dependencies: NativeEffectsRecoveryDependencies = {},
) {
  const { withQualifiedRuntimeLock } = await import("../../cloud/qualifiedRuntime.ts");
  const {
    decodePreparationRequest,
    decodePreparationResult,
    isPreparationJobId,
    preparationJobLock,
    preparationJobsDirectory,
    PREPARATION_LOCK,
  } = await import("./protocol.ts");
  const input = decode(value, isPreparationJobId);
  if (
    (dependencies.platform ?? process.platform) !== "darwin" ||
    (dependencies.architecture ?? process.arch) !== "arm64"
  )
    return fail();
  await directory(input.baseDir, "shared-ancestor");
  const runtime = NodePath.join(input.baseDir, "runtime");
  await directory(runtime, "shared-ancestor");
  const root = NodePath.join(runtime, "jones-preparation");
  await directory(root);
  return withQualifiedRuntimeLock(input.baseDir, PREPARATION_LOCK, () =>
    withQualifiedRuntimeLock(input.baseDir, preparationJobLock(input.jobId), async () => {
      const lifecyclePath = NodePath.join(root, "lifecycle", `${input.jobId}.json`);
      const syncLifecycle = () =>
        (dependencies.syncLifecycleDirectory ?? syncDirectory)(NodePath.dirname(lifecyclePath));
      const effectsPath = NodePath.join(root, "lifecycle", `${input.jobId}.effects.json`);
      const proofRoot = NodePath.join(runtime, "jones-preparation-recovery");
      const proofPath = NodePath.join(proofRoot, `${input.jobId}.json`);
      const planSha256 = digest(JSON.stringify(input));
      const gone = () => {
        const check = dependencies.absent ?? absent;
        if (!check(input.worker.pid) || !check(-input.worker.processGroup)) return fail();
      };
      const lifecycle = await read(lifecyclePath, 4096);
      const launch = record(lifecycle.value);
      const worker = record(launch.worker);
      if (
        launch.schema !== 1 ||
        launch.jobId !== input.jobId ||
        launch.kind !== "stage" ||
        worker.pid !== input.worker.pid ||
        worker.processGroup !== input.worker.processGroup
      )
        return fail();
      gone();
      if (launch.state === "released") {
        const saved = record((await read(proofPath)).value);
        if (
          saved.schema !== 1 ||
          saved.planSha256 !== planSha256 ||
          saved.releasedSha256 !== lifecycle.sha256 ||
          (mode !== "inspect" && saved.proofSha256 !== expectedProof)
        )
          return fail();
        const { proofSha256, ...evidence } = saved;
        if (digest(JSON.stringify(evidence)) !== proofSha256) return fail();
        await syncLifecycle();
        if ((await read(lifecyclePath, 4096)).sha256 !== lifecycle.sha256) return fail();
        return { schema: 1, state: "released", proofSha256, proofPath };
      }
      if (
        mode === "read-release" ||
        launch.state !== "started" ||
        lifecycle.sha256 !== input.expected.lifecycle
      )
        return fail();
      const jobDir = NodePath.join(preparationJobsDirectory(input.baseDir), input.jobId);
      const requestFile = NodePath.join(jobDir, "request.json");
      const resultFile = NodePath.join(jobDir, "result.json");
      const request = await read(requestFile, 64 * 1024);
      const result = await read(resultFile, 256 * 1024);
      const effects = await read(effectsPath, 4096);
      const job = decodePreparationRequest(request.value, jobDir);
      const outcome = decodePreparationResult(result.value, input.jobId, "stage");
      const native = record(effects.value);
      // The producer journals the whole device it attached when it could identify it.
      const journaledDevice = native.device;
      if (
        journaledDevice !== undefined &&
        (typeof journaledDevice !== "string" || !/^\/dev\/disk[0-9]+$/.test(journaledDevice))
      )
        return fail();
      if (
        request.sha256 !== input.expected.request ||
        result.sha256 !== input.expected.result ||
        effects.sha256 !== input.expected.effects ||
        job?.job.kind !== "stage" ||
        job.baseDir !== input.baseDir ||
        !job.processGroup ||
        job.job.host.platform !== "darwin" ||
        job.job.host.architecture !== "arm64" ||
        outcome?.ok !== false ||
        outcome.error.name !== "QualifiedRuntimeBlockedError" ||
        outcome.error.reason !== "busy" ||
        NATIVE_EFFECTS_PRODUCER_CONTRACT.heldMountPath(outcome.error.message) !== input.mountPath ||
        native.schema !== 1 ||
        native.jobId !== input.jobId ||
        native.pid !== input.worker.pid ||
        native.phase !== "native-effects"
      )
        return fail();
      const requestKeys = JSON.stringify(Object.keys(record(record(request.value).job)).sort());
      const buildSource =
        dependencies.buildSource === undefined
          ? BUILD_SOURCE
          : (dependencies.buildSource ?? undefined);
      if (
        job.job.cacheRoot !== NodePath.join(runtime, "jones-actions") ||
        !qualifiedProducer(job.job.candidate.installedSource, buildSource) ||
        (requestKeys !== JSON.stringify(STAGE_REQUEST_KEYS) &&
          requestKeys !== JSON.stringify(STAGE_REQUEST_KEYS_WITH_STORAGE))
      )
        return fail();
      const handle = jonesCandidateHandle(job.job.candidate);
      const indexPath = NodePath.join(job.job.cacheRoot, "completed", `${handle}.json`);
      const index = await read(indexPath, 4096, 2);
      const selection = record(index.value);
      if (
        index.sha256 !== input.expected.index ||
        selection.schema !== 1 ||
        selection.handle !== handle ||
        !absolute(selection.directory)
      )
        return fail();
      const stage = await requireJonesStageDirectory(
        job.job.cacheRoot,
        handle,
        selection.directory,
      );
      await directory(stage);
      const receiptPath = NodePath.join(stage, "jones-actions-stage.json");
      const receipt = await read(receiptPath, 128 * 1024);
      if (receipt.sha256 !== input.expected.receipt) return fail();
      const payload = record(receipt.value).payloadPath;
      if (
        !absolute(payload) ||
        NodePath.dirname(payload) !== stage ||
        (await NodeFSP.realpath(payload)) !== payload
      )
        return fail();
      const payloadStat = await NodeFSP.lstat(payload);
      const archivePath = NodePath.join(stage, "github-artifact.zip");
      const archiveStat = await NodeFSP.lstat(archivePath);
      const fileIdentity = (s: typeof payloadStat) => [
        s.dev,
        s.ino,
        s.nlink,
        s.size,
        s.mtimeMs,
        s.ctimeMs,
      ];
      for (const stat of [payloadStat, archiveStat]) {
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          (stat.mode & 0o077) !== 0 ||
          stat.uid !== process.getuid?.()
        )
          return fail();
      }
      const validate = dependencies.validateArtifact ?? validateJonesStagedArtifact;
      const artifact = await validate(stage, job.job.candidate);
      if (
        artifact.payloadPath !== payload ||
        artifact.stagedHandle !== handle ||
        artifact.receipt.sha256 !== input.expected.payload ||
        artifact.candidate.artifactDigest !== input.expected.archive ||
        artifact.candidate.platform !== "darwin" ||
        artifact.candidate.architecture !== "arm64"
      )
        return fail();
      const mountOwner = NodePath.dirname(input.mountPath);
      if (!NATIVE_EFFECTS_PRODUCER_CONTRACT.ownsMountPath(runtime, input.mountPath)) return fail();
      await directory(mountOwner);
      const nativePlist = dependencies.plist ?? plist;
      const image = record(await nativePlist("/usr/bin/hdiutil", ["imageinfo", "-plist", payload]));
      const properties = record(image.Properties);
      const size = record(image["Size Information"]);
      if (
        image.Format !== "UDZO" ||
        properties.Encrypted !== false ||
        properties.Partitioned !== false ||
        !Array.isArray(image.Segments) ||
        image.Segments.length !== 1 ||
        image.Segments[0] !== payload ||
        !positive(size["Total Bytes"])
      )
        return fail();
      const virtualBytes = size["Total Bytes"];
      const ownedAttachment = (devices: unknown[], mountedAt: unknown) => {
        const wholeDevice = /^\/dev\/disk[0-9]+$/;
        if (
          !devices.every(
            (device): device is string =>
              typeof device === "string" && /^\/dev\/disk[0-9]+(?:s[0-9]+)*$/.test(device),
          ) ||
          new Set(devices).size !== devices.length ||
          (mountedAt !== undefined &&
            (mountedAt !== input.mountPath || mountedAt.startsWith("/Volumes/")))
        )
          return fail();
        const whole = devices.filter((device) => wholeDevice.test(device));
        const device = whole[0];
        if (
          device === undefined ||
          whole.length !== 1 ||
          devices.some((entity) => entity !== device && !entity.startsWith(`${device}s`)) ||
          (journaledDevice !== undefined && journaledDevice !== device)
        )
          return fail();
        return {
          device,
          entities: [...devices].sort(),
          ...(mountedAt === undefined ? {} : { mountedAt }),
        };
      };
      const requireDisjointDevice = (
        { device }: ReturnType<typeof ownedAttachment>,
        images: ReadonlyArray<{ readonly entities: ReadonlyArray<{ readonly device: string }> }>,
      ) => {
        if (
          images.some((image) =>
            image.entities.some(
              (entity) => entity.device === device || entity.device.startsWith(`${device}s`),
            ),
          )
        )
          return fail();
      };
      const attachments = async () => {
        const raw = record(await nativePlist("/usr/bin/hdiutil", ["info", "-plist"]));
        if (!Array.isArray(raw.images) || raw.images.length > 1024) return fail();
        const images = [];
        let orphan: ReturnType<typeof ownedAttachment> | undefined;
        let entitiesCount = 0;
        for (const item of raw.images) {
          const attached = record(item);
          const path = attached["image-path"];
          const entities = attached["system-entities"];
          if (
            !absolute(path) ||
            !Array.isArray(entities) ||
            entities.length === 0 ||
            (entitiesCount += entities.length) > 8192
          )
            return fail();
          // Existing image paths must resolve; missing aliases cannot prove disjoint identity.
          const attachedStat = await NodeFSP.stat(path);
          const realPath = await NodeFSP.realpath(path);
          const sameInode =
            attachedStat.dev === payloadStat.dev && attachedStat.ino === payloadStat.ino;
          if (path === payload || realPath === payload || sameInode) {
            if (path !== payload || realPath !== payload || !sameInode) return fail();
            if (orphan !== undefined) return fail();
            let mountedAt: unknown;
            const devices = entities.map((entry) => {
              const entity = record(entry);
              const mount = entity["mount-point"];
              if (mount !== undefined) {
                if (mountedAt !== undefined) return fail();
                mountedAt = mount;
              }
              return entity["dev-entry"];
            });
            orphan = ownedAttachment(devices, mountedAt);
            continue;
          }
          const projected = entities.map((entry) => {
            const entity = record(entry);
            const device = entity["dev-entry"];
            const mount = entity["mount-point"];
            if (
              typeof device !== "string" ||
              !/^\/dev\/disk[0-9]+(?:s[0-9]+)*$/.test(device) ||
              (mount !== undefined &&
                (!absolute(mount) ||
                  mount === input.mountPath ||
                  mount === mountOwner ||
                  mount.startsWith(`${mountOwner}/`)))
            )
              return fail();
            return { device, ...(mount === undefined ? {} : { mount }) };
          });
          images.push({
            path,
            identity: [attachedStat.dev, attachedStat.ino],
            entities: projected.sort((a, b) => a.device.localeCompare(b.device)),
          });
        }
        if (orphan !== undefined) requireDisjointDevice(orphan, images);
        return { images: images.sort((a, b) => a.path.localeCompare(b.path)), orphan };
      };
      const inventory = async () => {
        const { images, orphan } = await attachments();
        const qualified = [];
        for (const image of images) {
          const roots = new Set(
            image.entities.map(({ device }) => device.replace(/s[0-9].*$/, "")),
          );
          const capacities = [];
          for (const device of [...roots].sort()) {
            const disk = record(
              await nativePlist("/usr/sbin/diskutil", ["info", "-plist", device]),
            );
            if (
              disk.WholeDisk !== true ||
              disk.DeviceNode !== device ||
              !positive(disk.TotalSize) ||
              disk.Size !== disk.TotalSize ||
              disk.IOKitSize !== disk.TotalSize ||
              disk.TotalSize === virtualBytes
            )
              return fail();
            capacities.push({ device, bytes: disk.TotalSize });
          }
          qualified.push({ ...image, capacities });
        }
        return { images: qualified, orphan };
      };
      const retained = await read(proofPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      const saved = retained === undefined ? undefined : record(retained.value);
      const firstObservation = await inventory();
      if (saved === undefined) {
        const second = await inventory();
        if (JSON.stringify(firstObservation) !== JSON.stringify(second)) return fail();
      } else if (firstObservation.orphan !== undefined || !Array.isArray(saved.inventory)) {
        return fail();
      }
      const first = firstObservation.images;
      const orphan = firstObservation.orphan;
      const otherAttachments = JSON.stringify(first.map(({ capacities: _, ...image }) => image));
      const verifyAttachment = async (expected?: typeof orphan) => {
        const current = await attachments();
        if (
          JSON.stringify(current.images) !== otherAttachments ||
          JSON.stringify(current.orphan) !== JSON.stringify(expected)
        )
          return fail();
      };
      await validate(stage, job.job.candidate);
      const snapshots = [
        [requestFile, request],
        [resultFile, result],
        [lifecyclePath, lifecycle],
        [effectsPath, effects],
        [indexPath, index],
        [receiptPath, receipt],
      ] as const;
      const fresh = async (mounted = false) => {
        gone();
        for (const [path, original] of snapshots) {
          const current = await read(path, LIMIT, path === indexPath ? 2 : 1);
          if (JSON.stringify(current) !== JSON.stringify(original)) return fail();
        }
        for (const [path, original] of [
          [payload, payloadStat],
          [archivePath, archiveStat],
        ] as const) {
          if (
            JSON.stringify(fileIdentity(await NodeFSP.lstat(path))) !==
            JSON.stringify(fileIdentity(original))
          )
            return fail();
        }
        const owner = await directory(mountOwner);
        const mount = await directory(
          input.mountPath,
          mounted ? { mountedOver: owner.dev } : "private",
        );
        if (
          !mounted &&
          (mount.dev !== owner.dev || (await NodeFSP.readdir(input.mountPath)).length !== 0)
        )
          return fail();
      };
      await fresh(orphan?.mountedAt !== undefined);
      let provedOrphan = orphan;
      if (saved?.orphanedAttachment !== undefined) {
        const historical = record(saved.orphanedAttachment);
        if (!Array.isArray(historical.entities)) return fail();
        provedOrphan = ownedAttachment(historical.entities, historical.mountedAt);
      }
      const released = { ...launch, state: "released" };
      const releasedBytes = `${JSON.stringify(released)}\n`;
      const evidence = {
        schema: 1,
        planSha256,
        input,
        virtualBytes,
        // The saved inventory records the original detach proof. Live inventory proves absence.
        inventory: saved === undefined ? first : saved.inventory,
        producerContract: {
          source: job.job.candidate.installedSource,
          command: NATIVE_EFFECTS_PRODUCER_CONTRACT.command,
          attachArguments: NATIVE_EFFECTS_PRODUCER_CONTRACT.attachArguments(
            input.mountPath,
            payload,
          ),
        },
        original: { request: job, result: outcome, lifecycle: launch, effects: native },
        files: snapshots.map(([path, snapshot]) => ({
          path,
          sha256: snapshot.sha256,
          identity: snapshot.identity,
        })),
        artifact: {
          handle,
          directory: stage,
          receipt: artifact.receipt,
          payloadIdentity: fileIdentity(payloadStat),
          archiveIdentity: fileIdentity(archiveStat),
        },
        releasedSha256: digest(releasedBytes),
        disposition: "native-effects-disjoint",
        // Apply detaches this exact whole device before it writes the proof.
        ...(provedOrphan === undefined ? {} : { orphanedAttachment: provedOrphan }),
      };
      const proofSha256 = digest(JSON.stringify(evidence));
      const proof = { ...evidence, proofSha256 };
      if (retained !== undefined && retained.sha256 !== digest(`${JSON.stringify(proof)}\n`))
        return fail();
      const attachmentState =
        orphan === undefined ? "absent" : orphan.mountedAt === undefined ? "attached" : "mounted";
      if (mode === "inspect") {
        return {
          schema: 1,
          state: "eligible",
          proofSha256,
          proofPath,
          evidence,
          attachmentState,
        } as const;
      }
      if (expectedProof !== proofSha256) return fail();
      if (orphan !== undefined) {
        const { resolveDarwinDetachTimeoutMs } =
          await import("../../cloud/qualifiedDarwinRuntime.ts");
        await fresh(orphan.mountedAt !== undefined);
        await verifyAttachment(orphan);
        dependencies.beforeApply?.(attachmentState);
        const timeoutMs = resolveDarwinDetachTimeoutMs();
        const { mountedAt, ...unmounted } = orphan;
        if (mountedAt !== undefined) {
          await (dependencies.unmount ?? unmountImage)(mountedAt, timeoutMs);
          await fresh();
          // Check for an exact unmounted attachment immediately before ejecting.
          await verifyAttachment(unmounted);
        }
        const detach = dependencies.detach ?? detachImage;
        // An exit status never proves absence; a fresh inventory must.
        await detach(orphan.device, timeoutMs).catch(() => undefined);
        const after = await inventory();
        if (after.orphan !== undefined || JSON.stringify(after.images) !== JSON.stringify(first))
          return fail();
        await fresh();
      } else dependencies.beforeApply?.(attachmentState);
      await makePrivateDirectory(proofRoot).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      await directory(proofRoot);
      await syncDirectory(runtime);
      const syncFile: NonNullable<NativeEffectsRecoveryDependencies["syncFile"]> =
        dependencies.syncFile ?? ((_file, descriptor) => descriptor.sync());
      await createProof(proofPath, proof, syncFile);
      await dependencies.checkpoint?.("proof-durable");
      await fresh();
      const temporary = `${lifecyclePath}.recovery-${proofSha256}.partial`;
      // Both locks are held. Unlink only this proof's temporary name, without following it.
      await NodeFSP.unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      await createProof(temporary, released, syncFile);
      await fresh();
      await dependencies.checkpoint?.("release-prepared");
      if (saved !== undefined && (await inventory()).orphan !== undefined) return fail();
      await fresh();
      if (saved === undefined) {
        await verifyAttachment();
      } else if ((await attachments()).orphan !== undefined) {
        // An unmounted reattachment leaves the mount directory empty.
        return fail();
      }
      await NodeFSP.rename(temporary, lifecyclePath);
      await syncLifecycle();
      await dependencies.checkpoint?.("release-durable");
      if ((await read(lifecyclePath)).sha256 !== digest(releasedBytes)) return fail();
      return { schema: 1, state: "released", proofSha256, proofPath };
    }),
  );
}

export interface HeldPreparationCleanup {
  readonly attachmentState: "absent" | "attached" | "mounted";
  readonly apply: (authorize: () => void) => Promise<boolean>;
}

/** Bind proof to the host ledger's held stage job. No proof is persisted by inspection. */
export async function inspectHeldPreparationCleanup(
  baseDir: string,
  receipt: Pick<
    JonesOperationReceipt,
    "phase" | "code" | "jobId" | "action" | "expectedInstalledSource"
  >,
  dependencies: NativeEffectsRecoveryDependencies = {},
): Promise<HeldPreparationCleanup | undefined> {
  const { phase, code, jobId, action, expectedInstalledSource } = receipt;
  if (
    (dependencies.platform ?? process.platform) !== "darwin" ||
    (dependencies.architecture ?? process.arch) !== "arm64" ||
    phase !== "held" ||
    code !== "cleanup-unconfirmed" ||
    jobId === undefined ||
    action.kind === "install"
  )
    return undefined;
  const bounded = (): NativeEffectsRecoveryDependencies => {
    let deadline = performance.now() + INVENTORY_BUDGET_MS;
    const remaining = () => {
      const ms = Math.floor(deadline - performance.now());
      return ms > 0 ? ms : fail();
    };
    const withEffectBudget =
      (effect: typeof detachImage) => async (target: string, timeoutMs: number) => {
        remaining();
        try {
          await effect(target, timeoutMs);
        } finally {
          // Checking native state after a command gets a fresh inventory budget.
          deadline = performance.now() + INVENTORY_BUDGET_MS;
        }
      };
    return {
      ...dependencies,
      plist: (executable, args) => (dependencies.plist ?? plist)(executable, args, remaining),
      unmount: withEffectBudget(dependencies.unmount ?? unmountImage),
      detach: withEffectBudget(dependencies.detach ?? detachImage),
      beforeApply: () => void remaining(),
    };
  };
  const inspection = bounded();
  try {
    const {
      decodePreparationRequest,
      decodePreparationResult,
      isPreparationJobId,
      preparationJobsDirectory,
    } = await import("./protocol.ts");
    if (!isPreparationJobId(jobId) || !absolute(baseDir)) return undefined;
    const runtime = NodePath.join(baseDir, "runtime");
    const root = NodePath.join(runtime, "jones-preparation");
    const lifecycleDir = NodePath.join(root, "lifecycle");
    const jobsDir = preparationJobsDirectory(baseDir);
    const jobDir = NodePath.join(jobsDir, jobId);
    await directory(baseDir, "shared-ancestor");
    await directory(runtime, "shared-ancestor");
    for (const path of [root, lifecycleDir, jobsDir, jobDir]) await directory(path);
    const lifecycle = await read(NodePath.join(lifecycleDir, `${jobId}.json`), 4096);
    const launch = record(lifecycle.value);
    const worker = record(launch.worker);
    if (launch.state !== "started" || !positive(worker.pid) || worker.processGroup !== worker.pid)
      return undefined;
    const request = await read(NodePath.join(jobDir, "request.json"), 64 * 1024);
    const result = await read(NodePath.join(jobDir, "result.json"), 256 * 1024);
    const effects = await read(NodePath.join(lifecycleDir, `${jobId}.effects.json`), 4096);
    const job = decodePreparationRequest(request.value, jobDir);
    const outcome = decodePreparationResult(result.value, jobId, "stage");
    if (job?.job.kind !== "stage" || outcome?.ok !== false) return undefined;
    const { candidate, cacheRoot } = job.job;
    if (
      cacheRoot !== NodePath.join(runtime, "jones-actions") ||
      candidate.installedSource !== expectedInstalledSource ||
      candidate.source !== (action.kind === "download" ? action.sourceSha : action.targetSource) ||
      (action.kind === "download" && candidate.artifactId !== action.artifactId)
    )
      return undefined;
    const mountPath = NATIVE_EFFECTS_PRODUCER_CONTRACT.heldMountPath(outcome.error.message);
    if (mountPath === undefined) return undefined;
    const handle = jonesCandidateHandle(candidate);
    await directory(cacheRoot);
    await directory(NodePath.join(cacheRoot, "completed"));
    const index = await read(NodePath.join(cacheRoot, "completed", `${handle}.json`), 4096, 2);
    const selection = record(index.value);
    if (!absolute(selection.directory)) return undefined;
    const stage = await requireJonesStageDirectory(cacheRoot, handle, selection.directory);
    await directory(stage);
    const staged = await read(NodePath.join(stage, "jones-actions-stage.json"), 128 * 1024);
    const payload = record(record(staged.value).receipt).sha256;
    if (typeof payload !== "string") return undefined;
    const input: NativeEffectsRecoveryRequest = {
      schema: 1,
      baseDir,
      jobId,
      worker: { pid: worker.pid, processGroup: worker.pid },
      mountPath,
      expected: {
        request: request.sha256,
        result: result.sha256,
        lifecycle: lifecycle.sha256,
        effects: effects.sha256,
        index: index.sha256,
        receipt: staged.sha256,
        payload,
        archive: candidate.artifactDigest,
      },
    };
    const proof = await recoverNativeEffects(input, "inspect", undefined, inspection);
    if (
      proof.state !== "eligible" ||
      proof.attachmentState === undefined ||
      typeof proof.proofSha256 !== "string"
    )
      return undefined;
    inspection.beforeApply?.(proof.attachmentState);
    const expectedProof = proof.proofSha256;
    const apply = async (authorize: () => void) => {
      const application = bounded();
      try {
        const outcome = await recoverNativeEffects(input, "apply", expectedProof, {
          ...application,
          beforeApply: (attachmentState) => {
            application.beforeApply?.(attachmentState);
            authorize();
          },
        });
        return outcome.state === "released";
      } catch {
        // A failed response may follow the atomic release. Re-read only its exact durable proof.
        const outcome = await recoverNativeEffects(
          input,
          "read-release",
          expectedProof,
          application,
        ).catch(() => undefined);
        return outcome?.state === "released";
      }
    };
    return { attachmentState: proof.attachmentState, apply };
  } catch {
    return undefined;
  }
}

export async function runNativeEffectsRecoveryCommand(
  args: readonly string[],
  dependencies: NativeEffectsRecoveryDependencies = {},
): Promise<void> {
  try {
    if (args.length === 1 && args[0] === "--probe") {
      process.stdout.write(
        `${JSON.stringify({ schema: 1, command: COMMAND, maintenanceOnly: true })}\n`,
      );
      return;
    }
    const allowMountedDetach = args.length === 6 && args[5] === ALLOW_MOUNTED_DETACH;
    if (
      (args[0] !== "inspect" && args[0] !== "apply") ||
      args[1] !== "--request" ||
      !absolute(args[2]) ||
      (args[0] === "inspect"
        ? args.length !== 3
        : (args.length !== 5 && !allowMountedDetach) ||
          args[3] !== "--expect-proof" ||
          !HASH.test(args[4] ?? ""))
    )
      return fail();
    const request = await read(args[2], 64 * 1024);
    const result = await recoverNativeEffects(request.value, args[0], args[4], {
      ...dependencies,
      beforeApply: (attachmentState) => {
        if (attachmentState === "mounted" && !allowMountedDetach) return fail();
        dependencies.beforeApply?.(attachmentState);
      },
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stdout.write(`${JSON.stringify({ schema: 1, state: "held" })}\n`);
    process.exitCode = 2;
  }
}
