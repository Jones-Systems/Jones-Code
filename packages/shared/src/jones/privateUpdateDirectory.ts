// oxlint-disable effecttsgo/node-builtin-import -- Native update state also runs in the launcher.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const PRIVATE_MODE = 0o700;

async function mkdir(directory: string, allowExisting: boolean): Promise<boolean> {
  try {
    await NodeFSP.mkdir(directory, { mode: PRIVATE_MODE });
    return true;
  } catch (cause) {
    if (
      allowExisting &&
      (cause as NodeJS.ErrnoException).code === "EEXIST" &&
      (await NodeFSP.stat(directory)).isDirectory()
    ) {
      return false;
    }
    throw cause;
  }
}

async function setCreatedMode(directory: string): Promise<void> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- POSIX mode bits do not apply on Windows.
  if (NodeOS.platform() === "win32") return;
  const stat = await NodeFSP.lstat(directory);
  if (!stat.isDirectory()) throw new Error("New update state directory changed during creation.");
  if ((stat.mode & 0o7777) === PRIVATE_MODE) return;

  // chmod resolves a path, so repair only where other users cannot replace the new entry.
  const parentMode = (await NodeFSP.stat(NodePath.dirname(directory))).mode;
  if ((parentMode & 0o022) !== 0 && (parentMode & 0o1000) === 0)
    throw new Error("Cannot set private mode under a writable update state parent.");
  await NodeFSP.chmod(directory, PRIVATE_MODE);
}

/** Create owner-only update state, preserving existing directory modes and ownership checks. */
export async function makePrivateDirectory(
  directory: string,
  { recursive = false }: { readonly recursive?: boolean } = {},
): Promise<void> {
  const parent = NodePath.dirname(directory);
  const created = await mkdir(directory, recursive).catch(async (cause: NodeJS.ErrnoException) => {
    if (!recursive || cause.code !== "ENOENT" || parent === directory) throw cause;
    // Repair each new ancestor before descending. The mask can remove its search permission.
    await makePrivateDirectory(parent, { recursive });
    return mkdir(directory, true);
  });
  if (created) await setCreatedMode(directory);
}

export async function makePrivateTempDirectory(prefix: string): Promise<string> {
  const directory = await NodeFSP.mkdtemp(prefix);
  await setCreatedMode(directory);
  return directory;
}
