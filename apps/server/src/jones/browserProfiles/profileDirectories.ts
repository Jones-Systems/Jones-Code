// oxlint-disable effecttsgo/node-builtin-import -- Shared with the Promise-based Playwright pool.
import { chromeReserved, deadLocalOwner } from "../browserEngine/ChromeProcess.ts";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import {
  PreviewProfileError,
  type ServerBrowserProfile,
} from "@t3tools/contracts/jones/browserProfiles";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const sentinel = ".jones-managed-profile";
const marker = Schema.Struct({
  version: Schema.Literal(1),
  profileId: Schema.String,
  createdAt: Schema.String,
});
const decodeMarker = Schema.decodeSync(Schema.fromJsonString(marker));
const extension = "aeblfdkhhhdcdjpifhhbdiojplfjncoa";

export function profileLeaf(id: string) {
  if (!id) throw new Error("A browser profile ID is required.");
  return id === "." || id === ".." ? id.replaceAll(".", "%2E") : encodeURIComponent(id);
}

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

async function checkMarker(folder: string, id: string, required: boolean) {
  const file = NodePath.join(folder, sentinel);
  const info = await stat(file);
  if (!info && !required) return;
  if (
    !info?.isFile() ||
    info.size > 1024 ||
    decodeMarker(await NodeFSP.readFile(file, "utf8")).profileId !== id
  )
    throw new Error("The browser profile marker is missing or does not match.");
}

export const isInstalledChromeRoot = (profilesDir: string) =>
  NodePath.basename(NodePath.dirname(profilesDir)) === "installed-chrome";

export async function verifyClearDirectory(profilesDir: string, id: string) {
  const installed = isInstalledChromeRoot(profilesDir);
  const browser = installed
    ? NodePath.dirname(NodePath.dirname(profilesDir))
    : NodePath.dirname(profilesDir);
  const parts = [
    NodePath.basename(browser),
    ...(installed ? ["installed-chrome"] : []),
    NodePath.basename(profilesDir),
    profileLeaf(id),
  ];
  const folder = await directory(NodePath.dirname(browser), parts);
  if (!folder) return false;
  await checkMarker(folder, id, installed);
  return true;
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
  const leaf = profileLeaf(id);
  const folder = NodePath.join(root, leaf);
  if (await directory(root, [leaf])) return folder;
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
  if (!(await directory(root, [leaf]))) throw new Error("Missing Chrome profile.");
  return folder;
}

export async function prepareInstalledDirectory(profilesDir: string, id: string) {
  const browser = NodePath.dirname(NodePath.dirname(profilesDir));
  const root = await directory(
    NodePath.dirname(browser),
    [NodePath.basename(browser), "installed-chrome", NodePath.basename(profilesDir)],
    true,
  );
  if (!root) throw new Error("Cannot prepare the installed Chrome profile directory.");
  await prepareChromeFolder(root, id, DateTime.formatIso(DateTime.nowUnsafe()));
}

const setupMarker = ".jones-setup-open";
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
export async function prepareManagedDirectory(stateDir: string, profile: ServerBrowserProfile) {
  if (profile.storeClass !== "managed-chrome" || !/^managed-[a-f0-9-]{36}$/.test(profile.id))
    throw new Error("Invalid managed profile.");
  const root = await directory(stateDir, managedParts, true);
  if (!root) throw new Error("Cannot prepare the managed profile directory.");
  await NodeFSP.chmod(root, 0o700);
  let folder: string;
  try {
    folder = await prepareChromeFolder(root, profile.id, profile.createdAt);
    await checkMarker(folder, profile.id, true);
  } catch {
    throw new PreviewProfileError({
      message: "The profile folder could not be verified. Create another profile.",
    });
  }
  if (
    chromeReserved(folder) ||
    (await lockHeld(folder, "SingletonLock")) ||
    (await lockHeld(folder, setupMarker))
  )
    throw new Error("Quit Chrome (⌘Q) in the setup window before opening this profile.");
  await NodeFSP.chmod(folder, 0o700);
  return folder;
}

export async function profilePresence(
  stateDir: string,
  profile: ServerBrowserProfile,
  ownsStream = false,
) {
  const managed = profile.storeClass === "managed-chrome";
  const parts = managed
    ? managedParts
    : profile.storeClass === "isolated-chrome"
      ? ["server-browser", "installed-chrome", "profiles"]
      : ["server-browser", "profiles"];
  let folder;
  try {
    folder = await directory(stateDir, [...parts, profileLeaf(profile.id)]);
    if (!managed || !folder)
      return { hasLocalProfileDir: !!folder, detected1PasswordExtension: false };
    await checkMarker(folder, profile.id, true);
  } catch {
    // A bad entry is unavailable for display. Launch and clear still verify ownership strictly.
    return { hasLocalProfileDir: false, detected1PasswordExtension: false };
  }
  // Only directory existence. Never read extension files, preferences or any browser database.
  const detected = async (parts: string[]) =>
    !!(await directory(folder, [...parts, "Extensions", extension]).catch(() => undefined));
  return {
    hasLocalProfileDir: true,
    setupOpen:
      (await lockHeld(folder, setupMarker)) ||
      (!ownsStream && (chromeReserved(folder) || (await lockHeld(folder, "SingletonLock")))),
    detected1PasswordExtension: (await detected(["Default"])) || (await detected([])),
  };
}
