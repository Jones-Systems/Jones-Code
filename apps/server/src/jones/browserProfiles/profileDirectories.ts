// oxlint-disable effecttsgo/node-builtin-import -- Shared with the Promise-based Playwright pool.
import { chromeReserved, deadLocalOwner } from "../browserEngine/ChromeProcess.ts";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import {
  isManagedProfileId,
  isPreviewProfileError,
  PreviewProfileError,
  type ServerBrowserProfile,
} from "@t3tools/contracts/jones/browserProfiles";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Schema from "effect/Schema";

const sentinel = ".jones-managed-profile";
const marker = Schema.Struct({
  version: Schema.Literal(1),
  profileId: Schema.String,
  createdAt: Schema.String,
});
const decodeMarker = Schema.decodeSync(Schema.fromJsonString(marker));
const extension = "aeblfdkhhhdcdjpifhhbdiojplfjncoa";

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const stat = (file: string) =>
  NodeFSP.lstat(file).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return undefined;
  });

// Walk from the trusted state directory. Checking only the final component would allow a
// redirected profiles root, including one that points at the person's normal Chrome.
async function directory(parent: string, parts: readonly string[], create = false) {
  let current = parent;
  for (const part of parts) {
    const next = NodePath.join(current, part);
    if (NodePath.dirname(next) !== current || !part) throw new Error("Invalid browser directory.");
    if (create)
      await NodeFSP.mkdir(next, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    const info = await stat(next);
    if (!info) return undefined;
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (await NodeFSP.realpath(next)) !== NodePath.join(await NodeFSP.realpath(current), part)
    )
      throw new Error("Unsafe browser profile directory.");
    current = next;
  }
  return current;
}

async function checkMarker(folder: string, id: string) {
  const file = NodePath.join(folder, sentinel);
  const info = await stat(file);

  if (
    !info?.isFile() ||
    info.size > 1024 ||
    decodeMarker(await NodeFSP.readFile(file, "utf8")).profileId !== id
  )
    throw new Error("The browser profile marker is missing or does not match.");
}

// A plain POSIX rename can replace an empty, unowned directory even after a
// successful absence check. Require exclusive publication in the same syscall.
// Use the on-disk native dependency in the packaged server, as in os-jank.
const requireNative = NodeModule.createRequire(import.meta.url);
export async function publishChromeDirectory(staging: string, folder: string) {
  const platform = HostProcess.Platform.defaultValue();
  if (platform === "win32") return NodeFSP.rename(staging, folder);
  const koffi = requireNative("koffi") as typeof import("koffi");
  const libc = koffi.load(null);
  const RENAME_EXCL = 4;
  const AT_FDCWD = -100;
  const RENAME_NOREPLACE = 1;
  const result =
    platform === "darwin"
      ? libc.func("int renamex_np(const char *, const char *, unsigned int)")(
          staging,
          folder,
          RENAME_EXCL,
        )
      : libc.func("int renameat2(int, const char *, int, const char *, unsigned int)")(
          AT_FDCWD,
          staging,
          AT_FDCWD,
          folder,
          RENAME_NOREPLACE,
        );
  if (result !== 0)
    throw new Error("Chrome profile publication failed (errno " + koffi.errno() + ").");
}

// Only mark a directory we just created. Opening an old folder cannot confer deletion rights.
async function prepareChromeFolder(root: string, id: string, createdAt: string) {
  const folder = NodePath.join(root, id);
  if (await directory(root, [id])) return folder;
  // A crash can leave an unused staging directory, never an unmarked profile
  // at the catalog path. A concurrent winner has a nonempty, marked directory.
  const staging = await NodeFSP.mkdtemp(NodePath.join(root, ".jones-new-"));
  const file = NodePath.join(staging, sentinel);
  let published = false;
  try {
    await NodeFSP.writeFile(file, JSON.stringify({ version: 1, profileId: id, createdAt }), {
      flag: "wx",
      mode: 0o600,
    });
    try {
      await publishChromeDirectory(staging, folder);
      published = true;
    } catch (cause) {
      if (!(await stat(folder))) throw cause;
    }
  } finally {
    if (!published) {
      await NodeFSP.rm(file, { force: true });
      await NodeFSP.rmdir(staging);
    }
  }
  if (!(await directory(root, [id]))) throw new Error("Missing Chrome profile.");
  return folder;
}

// Chromium stores a host-PID symlink. Read only the link itself, never its target.
// Signal 0 checks existence without sending a signal. Only ESRCH proves a stale local lock.
async function lockHeld(folder: string, name: string) {
  const lock = NodePath.join(folder, name);
  const info = await stat(lock);
  if (!info) return false;
  if (!info.isSymbolicLink()) return true;
  const target = await NodeFSP.readlink(lock).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return undefined;
  });
  if (target === undefined) return false;
  const match = /^(.+)-(\d+)$/.exec(target);
  return !match || !deadLocalOwner(match[1]!, Number(match[2]));
}

const managedParts = ["server-browser", "managed-chrome", "profiles"];
export async function prepareManagedDirectory(
  stateDir: string,
  profile: ServerBrowserProfile,
  onError?: (cause: unknown) => void,
) {
  try {
    if (profile.storeClass !== "managed-chrome" || !isManagedProfileId(profile.id))
      throw new Error("Invalid managed profile.");
    const root = await directory(stateDir, managedParts, true);
    if (!root) throw new Error("Missing managed profile root.");
    await NodeFSP.chmod(root, 0o700);
    const folder = await prepareChromeFolder(root, profile.id, profile.createdAt);
    await checkMarker(folder, profile.id);
    if (chromeReserved(folder) || (await lockHeld(folder, "SingletonLock")))
      throw new PreviewProfileError({
        message: "Quit Chrome (⌘Q) in the setup window before opening this profile.",
      });
    await NodeFSP.chmod(folder, 0o700);
    return folder;
  } catch (cause) {
    if (isPreviewProfileError(cause)) throw cause;
    onError?.(cause);
    throw new PreviewProfileError({
      message: "The profile folder could not be verified. Create another profile.",
    });
  }
}

export async function profilePresence(
  stateDir: string,
  profile: ServerBrowserProfile,
  ownsStream = false,
) {
  let folder;
  try {
    folder = await directory(stateDir, [...managedParts, profile.id]);
    if (!folder) return { ready: false, detected1PasswordExtension: false };
    await checkMarker(folder, profile.id);
  } catch {
    // A bad entry is unavailable for display. Launch still verifies ownership strictly.
    return { ready: false, detected1PasswordExtension: false };
  }
  // Only directory existence. Never read extension files, preferences or any browser database.
  const detected = async (parts: string[]) =>
    !!(await directory(folder, [...parts, "Extensions", extension]).catch(() => undefined));
  return {
    ready: true,
    setupOpen: !ownsStream && (chromeReserved(folder) || (await lockHeld(folder, "SingletonLock"))),
    detected1PasswordExtension: (await detected(["Default"])) || (await detected([])),
  };
}
