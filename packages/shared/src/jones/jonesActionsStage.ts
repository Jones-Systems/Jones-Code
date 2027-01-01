// oxlint-disable effecttsgo/node-builtin-import -- Immutable updater staging and exclusive completion publication.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { withPrivateJournalLock } from "./privateJournal.ts";
import { makePrivateDirectory, makePrivateTempDirectory } from "./privateUpdateDirectory.ts";

const HANDLE = /^[a-f0-9]{64}$/;
const ATTEMPT = /^stage-[a-zA-Z0-9]+$/;

function requireHandle(handle: string): void {
  if (!HANDLE.test(handle)) throw new Error("Invalid Jones stage handle.");
}

async function directory(path: string, device?: number): Promise<string> {
  const resolved = NodePath.resolve(path);
  const info = await NodeFSP.lstat(resolved);
  if (
    !info.isDirectory() ||
    (process.getuid && info.uid !== process.getuid()) ||
    (device !== undefined && info.dev !== device) ||
    (await NodeFSP.realpath(resolved)) !== resolved
  )
    throw new Error("The Jones stage directory is not a canonical directory.");
  return resolved;
}

async function childDirectory(root: string, name: string): Promise<string> {
  const child = NodePath.join(root, name);
  await makePrivateDirectory(child, { recursive: true });
  return directory(child, (await NodeFSP.lstat(root)).dev);
}

async function syncDirectory(path: string): Promise<void> {
  const stream = await NodeFSP.open(path, "r");
  try {
    await stream.sync();
  } finally {
    await stream.close();
  }
}

/** Accept legacy completed stages and immutable attempts; never follow an index outside its root. */
export async function requireJonesStageDirectory(
  root: string,
  handle: string,
  path: string,
): Promise<string> {
  requireHandle(handle);
  const canonicalRoot = await directory(root);
  const relative = NodePath.relative(canonicalRoot, path).split(NodePath.sep);
  if (
    path !== NodePath.resolve(path) ||
    !(
      (relative.length === 1 && relative[0] === handle) ||
      (relative.length === 3 &&
        relative[0] === "attempts" &&
        ATTEMPT.test(relative[1] ?? "") &&
        relative[2] === handle)
    )
  )
    throw new Error("The Jones stage is outside its qualified root.");
  return directory(path, (await NodeFSP.lstat(canonicalRoot)).dev);
}

async function optionalStat(path: string) {
  try {
    return await NodeFSP.lstat(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    return undefined;
  }
}

/** Only the attempt itself may be absent. A surviving attempt with missing contents is damaged. */
export async function inspectJonesStageIndex(root: string, handle: string) {
  requireHandle(handle);
  const canonicalRoot = await directory(root);
  const device = (await NodeFSP.lstat(canonicalRoot)).dev;
  const completed = NodePath.join(canonicalRoot, "completed");
  if (!(await optionalStat(completed))) return undefined;
  await directory(completed, device);
  const index = NodePath.join(completed, `${handle}.json`);
  const info = await optionalStat(index);
  if (!info) return undefined;
  if (
    !info.isFile() ||
    info.size > 4096 ||
    info.dev !== device ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw new Error("Unknown Jones completion index.");
  const raw = await NodeFSP.readFile(index, "utf8");
  const value: unknown = JSON.parse(raw);
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 3 ||
    !("schema" in value) ||
    value.schema !== 1 ||
    !("handle" in value) ||
    value.handle !== handle ||
    !("directory" in value) ||
    typeof value.directory !== "string"
  )
    throw new Error("Invalid Jones completion index.");
  const path = value.directory;
  const attempts = NodePath.join(canonicalRoot, "attempts");
  const attempt = NodePath.dirname(path);
  if (path !== NodePath.join(canonicalRoot, handle)) {
    if (
      !ATTEMPT.test(NodePath.basename(attempt)) ||
      path !== NodePath.join(attempts, NodePath.basename(attempt), handle)
    )
      throw new Error("Invalid Jones completion path.");
    await directory(attempts, device);
    if (!(await optionalStat(attempt))) {
      // Recheck the parent after ENOENT: a vanished parent is never proof of a missing attempt.
      await directory(attempts, device);
      if (await optionalStat(NodePath.join(canonicalRoot, handle)))
        throw new Error("Conflicting legacy Jones stage.");
      return { missing: true, index, info, raw, path } as const;
    }
    await directory(attempt, device);
    const evidence = await NodeFSP.lstat(NodePath.join(attempt, "completion.json"));
    if (!evidence.isFile() || evidence.dev !== device || evidence.ino !== info.ino)
      throw new Error("Jones completion evidence does not match its index.");
  }
  await directory(path, device);
  return { missing: false, index, info, raw, path } as const;
}

/** Serialize stale-index removers. Publication itself still uses an exclusive hard link. */
export async function retireMissingJonesStageIndex(
  root: string,
  handle: string,
  expected: { readonly dev: number; readonly ino: number; readonly raw: string },
) {
  const canonicalRoot = await directory(root);
  const completed = NodePath.join(canonicalRoot, "completed");
  // Beside the store, never inside it: after a rollback, an older version refuses every new app
  // preparation when it finds an unknown name in the store or its completed directory.
  const lock = await childDirectory(
    NodePath.dirname(canonicalRoot),
    `${NodePath.basename(canonicalRoot)}-completion-lock`,
  );
  await withPrivateJournalLock(lock, async () => {
    const current = await inspectJonesStageIndex(root, handle);
    if (!current) return;
    if (
      !current.missing ||
      current.info.dev !== expected.dev ||
      current.info.ino !== expected.ino ||
      current.raw !== expected.raw
    )
      throw new Error("Jones completion changed during cleanup.");
    await NodeFSP.unlink(current.index);
    await syncDirectory(completed);
  });
}

export async function findJonesCompletedStage(
  root: string,
  handle: string,
  receiptName: string,
): Promise<string | undefined> {
  const canonicalRoot = await directory(root);
  const index = await inspectJonesStageIndex(canonicalRoot, handle);
  if (index) {
    if (index.missing) return undefined;
    const receipt = await NodeFSP.lstat(NodePath.join(index.path, receiptName));
    if (!receipt.isFile() || receipt.dev !== index.info.dev || receipt.uid !== index.info.uid)
      throw new Error("Unknown Jones completion receipt.");
    return index.path;
  }
  const legacy = NodePath.join(canonicalRoot, handle);
  try {
    await requireJonesStageDirectory(canonicalRoot, handle, legacy);
    await NodeFSP.lstat(NodePath.join(legacy, receiptName));
    return legacy;
  } catch (cause) {
    // A legacy directory without a completion receipt is preserved, not overwritten or reused.
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
}

export async function createJonesStageAttempt(root: string, handle: string) {
  requireHandle(handle);
  const canonicalRoot = await directory(root);
  const index = await inspectJonesStageIndex(canonicalRoot, handle);
  if (index?.missing)
    await retireMissingJonesStageIndex(canonicalRoot, handle, {
      dev: index.info.dev,
      ino: index.info.ino,
      raw: index.raw,
    });
  const attempts = await childDirectory(canonicalRoot, "attempts");
  const attemptRoot = await makePrivateTempDirectory(NodePath.join(attempts, "stage-"));
  const path = NodePath.join(attemptRoot, handle);
  try {
    await makePrivateDirectory(path);
    return { directory: path, attemptRoot };
  } catch (cause) {
    try {
      await NodeFSP.rmdir(attemptRoot);
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], "Stage creation and cleanup failed.", {
        cause: cleanup,
      });
    }
    throw cause;
  }
}

/** The index is visible only as a complete file. A competing or unknown index is never replaced. */
export async function publishJonesCompletedStage(
  root: string,
  handle: string,
  path: string,
  receiptName: string,
): Promise<string> {
  const canonicalRoot = await directory(root);
  await requireJonesStageDirectory(canonicalRoot, handle, path);
  if (!(await NodeFSP.lstat(NodePath.join(path, receiptName))).isFile())
    throw new Error("The Jones stage has no ordinary completion receipt.");
  const completed = await childDirectory(canonicalRoot, "completed");
  const index = NodePath.join(completed, `${handle}.json`);
  const temporary = NodePath.join(NodePath.dirname(path), "completion.json");
  const file = await NodeFSP.open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify({ schema: 1, handle, directory: path }) + "\n", "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  await syncDirectory(path);
  await syncDirectory(NodePath.dirname(path));
  await syncDirectory(NodePath.dirname(NodePath.dirname(path)));
  try {
    await NodeFSP.link(temporary, index);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
  }
  await syncDirectory(completed);
  await syncDirectory(canonicalRoot);
  const selected = await findJonesCompletedStage(canonicalRoot, handle, receiptName);
  if (selected === undefined)
    throw new Error("Jones completion publication could not be read back.");
  return selected;
}
