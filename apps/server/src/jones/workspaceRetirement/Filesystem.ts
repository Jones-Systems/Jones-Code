// oxlint-disable effecttsgo/node-builtin-import -- Native no-follow descriptor adapter; callers own the Effect lifetime.
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import { darwinFilesystem } from "./DarwinFilesystem.ts";

export const sha256 = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");
export function canonical(value: unknown): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sorted)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, x]) => [k, sorted(x)]),
          )
        : v;
  return JSON.stringify(sorted(value)).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
export const inside = (path: string, root: string) =>
  path === root || path.startsWith(root + NodePath.sep);
// Only a genuinely absent component may be projected from its existing parent.
// A dangling link, loop, unreadable ancestor or noncanonical input is uncertain.
export async function physicalPath(path: string): Promise<string> {
  if (!NodePath.isAbsolute(path) || NodePath.normalize(path) !== path || path.includes("\ufffd"))
    throw new Error("identity_mismatch");
  // lstat follows a final symlink with a trailing slash. Inspect the link itself
  // so a dangling alias cannot look like an absent, projectable component.
  let existing = NodePath.resolve(path);
  while (!(await exists(existing))) {
    const parent = NodePath.dirname(existing);
    if (parent === existing) throw new Error("identity_mismatch");
    existing = parent;
  }
  return NodePath.join(await NodeFSP.realpath(existing), NodePath.relative(existing, path));
}

const lstatIfPresent = (path: string) =>
  NodeFSP.lstat(path, { bigint: true }).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== "ENOENT") throw cause;
    return null;
  });

const directoryId = (stat: NodeFS.BigIntStats) => `${stat.dev}:${stat.ino}`;

export async function checkoutDirectoryId(root: string) {
  const stat = await lstatIfPresent(root);
  return stat?.isDirectory() ? directoryId(stat) : null;
}

// A link under the checkout can point back out. Neither the stored spelling
// nor realpath alone records that removing the link would break the binding.
export async function checkoutDependencies(path: string) {
  const physical = await physicalPath(path);
  const prefixes = new Set<string>();
  const directories = new Set<string>();
  const pending = path.split(NodePath.sep).reverse();
  let current = NodePath.parse(path).root;
  let links = 0;
  let steps = 0;
  while (pending.length) {
    if (++steps > 1024) throw new Error("bound_exceeded");
    const part = pending.pop()!;
    if (!part || part === ".") continue;
    if (part === "..") {
      current = NodePath.dirname(current);
      continue;
    }
    const next = NodePath.join(current, part);
    prefixes.add(next);
    const stat = await lstatIfPresent(next);
    if (!stat) {
      // physicalPath has already rejected dangling links and loops. Only
      // a missing suffix of the original spelling may be projected.
      current = NodePath.join(next, ...pending.reverse());
      break;
    }
    if (!stat.isSymbolicLink()) {
      // Let the filesystem decide whether differently cased names are the same directory.
      if (stat.isDirectory()) directories.add(directoryId(stat));
      current = next;
      continue;
    }
    if (++links > 40) throw new Error("bound_exceeded");
    const link = await NodeFSP.readlink(next);
    if (
      link.includes("\ufffd") ||
      snapshot(stat) !== snapshot(await NodeFSP.lstat(next, { bigint: true }))
    )
      throw new Error("identity_mismatch");
    // Expand one link at a time, including links embedded in another link's
    // target. Resolving ".." before this step could skip a dependency.
    if (NodePath.isAbsolute(link)) current = NodePath.parse(link).root;
    pending.push(...link.split(NodePath.sep).reverse());
  }
  if (current !== physical || (links && (await physicalPath(path)) !== physical))
    throw new Error("identity_mismatch");
  return (root: string, id: string | null) =>
    inside(physical, root) || prefixes.has(root) || (id !== null && directories.has(id));
}

export async function dependsOnCheckout(path: string, roots: readonly string[]): Promise<boolean> {
  if (roots.some((root) => inside(path, root))) return true;
  const depends = await checkoutDependencies(path);
  for (const root of roots) {
    if (depends(root, await checkoutDirectoryId(root))) return true;
  }
  return false;
}
export const snapshot = (s: NodeFS.BigIntStats) =>
  [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(":");
/**
 * User-placed secret names. Regenerable build, output and cache roots hold a
 * path with one of these names; nothing broader applies inside them.
 */
export const outputSecretName = (name: string) => {
  const n = name.toLowerCase();
  return (
    (n.startsWith(".env") && ![".example", ".sample", ".template"].some((x) => n.endsWith(x))) ||
    /\.(pem|key|p12|pfx)$/.test(n) ||
    n === ".netrc"
  );
};
/** The preserve-set names: the user-placed secret names plus `id_*`, `.npmrc`, `.pypirc` and `*credentials*`. */
export const sensitive = (name: string) => {
  const n = name.toLowerCase();
  return (
    outputSecretName(name) ||
    n.startsWith("id_") ||
    n === ".npmrc" ||
    n === ".pypirc" ||
    n.includes("credentials")
  );
};
const directoryPaths = new Map<number, string>();
// oxlint-disable-next-line t3code/no-global-process-runtime -- Descriptor paths and no-follow syscalls bind to the actual host ABI, including standalone setup; an injected application platform cannot select that ABI.
export const nativePlatform = process.platform;
export const fdPath = (fd: number) =>
  nativePlatform === "darwin" ? directoryPaths.get(fd)! : `/proc/self/fd/${fd}`;
export async function openRelative(root: NodeFSP.FileHandle, relpath: string, directory = false) {
  const parts = relpath.split("/").filter(Boolean);
  if (parts.some((x) => x === "." || x === ".." || x.includes("\0")))
    throw new Error("identity_mismatch");
  let parent = root;
  try {
    for (let i = 0; i < parts.length; i++) {
      const next = await NodeFSP.open(
        `${fdPath(parent.fd)}/${parts[i]}`,
        NodeFS.constants.O_RDONLY |
          NodeFS.constants.O_NOFOLLOW |
          NodeFS.constants.O_NONBLOCK |
          (i < parts.length - 1 || directory ? NodeFS.constants.O_DIRECTORY : 0),
      );
      if (nativePlatform === "darwin")
        directoryPaths.set(next.fd, NodePath.join(fdPath(parent.fd), parts[i]!));
      if (parent !== root) await parent.close();
      parent = next;
    }
    if (parent === root) {
      // The descriptor link is an intermediate anchor on Linux. Opening it as
      // the final component with O_NOFOLLOW rejects /proc/self/fd/N itself.
      const copy = await NodeFSP.open(
        `${fdPath(root.fd)}/.`,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY | NodeFS.constants.O_NOFOLLOW,
      );
      if (nativePlatform === "darwin") directoryPaths.set(copy.fd, fdPath(root.fd));
      return copy;
    }
    return parent;
  } catch (cause) {
    if (parent !== root) await parent.close();
    throw cause;
  }
}
export async function openAbsolute(path: string, directory = false) {
  if (!NodePath.isAbsolute(path) || NodePath.normalize(path) !== path)
    throw new Error("identity_mismatch");
  const anchor = await NodeFSP.open("/", NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY);
  if (nativePlatform === "darwin") directoryPaths.set(anchor.fd, "/");
  try {
    return await openRelative(anchor, path.slice(1), directory);
  } finally {
    await anchor.close();
  }
}
export async function readBounded(path: string, limit: number, allowLink = false) {
  if (nativePlatform === "darwin") {
    const value = (await darwinFilesystem({ operation: "read", path, limit, allowLink })) as {
      bytes: string;
    };
    return Buffer.from(value.bytes, "base64");
  }
  if (allowLink) {
    const parent = await openAbsolute(NodePath.dirname(path), true);
    try {
      const leaf = NodePath.join(fdPath(parent.fd), NodePath.basename(path));
      const before = await NodeFSP.lstat(leaf, { bigint: true });
      if (before.isSymbolicLink()) {
        const target = await NodeFSP.readlink(leaf, { encoding: "buffer" });
        if (
          target.length > limit ||
          snapshot(before) !== snapshot(await NodeFSP.lstat(leaf, { bigint: true }))
        )
          throw new Error("observation_failed");
        return target;
      }
    } finally {
      await parent.close();
    }
  }
  const file = await openAbsolute(path);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) throw new Error("bound_exceeded");
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await file.read(bytes, offset, bytes.length - offset, null);
      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }
    if (
      offset !== Number(before.size) ||
      snapshot(before) !== snapshot(await file.stat({ bigint: true }))
    )
      throw new Error("observation_failed");
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}
export function subprocessTimeout(budgetMs: number, maximumMs = Infinity) {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0)
    throw new Error("subprocess_timeout_budget_invalid");
  return Math.max(1, Math.floor(Math.min(maximumMs, budgetMs)));
}
export function git(cwd: string, args: readonly string[], timeout = 10000): Promise<Buffer> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
  };
  for (const key of Object.keys(env))
    if (
      /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(
        key,
      )
    )
      delete env[key as keyof typeof env];
  return new Promise((resolve, reject) =>
    NodeChildProcess.execFile(
      "git",
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.quotePath=false",
        "-C",
        cwd,
        ...args,
      ],
      { env, encoding: "buffer", timeout: subprocessTimeout(timeout), maxBuffer: 32 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    ),
  );
}
export async function exists(path: string) {
  try {
    await NodeFSP.lstat(path);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw cause;
  }
}
