// oxlint-disable effecttsgo/node-builtin-import -- Isolated Git object stores and bounded binary reads.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { MAX_WORKSPACE_BUNDLE_BYTES } from "@t3tools/contracts/jones/workspaceInspection";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";

import { pathReason, protectedLocation } from "./disclosure.ts";
import { type Git, nul, oid } from "./git.ts";
import { InspectionInputError } from "./inspect.ts";

export const SNAPSHOT_REF = "refs/jones/workspace-snapshot";
export const MAX_TREE_BYTES = 256 * 1024 * 1024;
const batchBytes = 8 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface Entry {
  readonly path: string;
  readonly mode: string;
  readonly id: string;
}

export function safePath(root: string, path: string, blocked: readonly string[]) {
  return (
    pathReason(root, path, blocked) ??
    // Reject names with alternate filesystem interpretations before touching a checkout.
    (path
      .split("/")
      .some(
        (part) =>
          /[:*?"<>|]|[. ]$/u.test(part) ||
          /^(?:git~[0-9]+$|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))/iu.test(part),
      )
      ? "unsafe_path"
      : null)
  );
}

export function safeSymlink(root: string, path: string, bytes: Buffer, blocked: readonly string[]) {
  try {
    const target = utf8.decode(bytes);
    // A parent step is safe only before any component that could itself be a symlink.
    const components = target.split("/").filter((part) => part !== "" && part !== ".");
    const firstName = components.findIndex((part) => part !== "..");
    const relative = NodePath.posix.normalize(
      NodePath.posix.join(NodePath.posix.dirname(path), target),
    );
    return target !== "" &&
      !NodePath.posix.isAbsolute(target) &&
      (firstName === -1 || !components.slice(firstName).includes("..")) &&
      !/[:\\\p{Cc}\p{Cf}]/u.test(target) &&
      (relative === "." || safePath(root, relative.replace(/\/$/u, ""), blocked) === null)
      ? target
      : null;
  } catch {
    return null;
  }
}

export const lfsPointer = (bytes: Buffer) =>
  /^version https:\/\/(git-lfs\.github\.com|hawser\.github\.com)\/spec\/v1\r?\n/u.test(
    bytes.subarray(0, 100).toString("ascii"),
  );

export async function repositoryFingerprint(git: Git, root: string) {
  const [url] = nul(
    await git.text(root, ["config", "--null", "--get", "remote.origin.url"], {
      allowMissing: true,
      limit: 8192,
    }),
  );
  return url
    ? NodeCrypto.createHash("sha256").update(normalizeGitRemoteUrl(url)).digest("hex")
    : null;
}

export async function withSnapshotGit<A>(
  git: Git,
  root: string,
  blocked: readonly string[],
  use: (bare: string, scratch: string) => Promise<A>,
) {
  const [commonPath, objectPath] = (
    await git.text(
      root,
      ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-path", "objects"],
      {
        limit: 8192,
      },
    )
  )
    .trimEnd()
    .split("\n");
  if (commonPath === undefined || objectPath === undefined)
    throw new InspectionInputError("The checkout's Git directory could not be verified.");
  const [common, objects, temporary] = await Promise.all([
    NodeFSP.realpath(commonPath),
    NodeFSP.realpath(objectPath),
    NodeFSP.realpath(NodeOS.tmpdir()),
  ]);
  if (
    !NodePath.isAbsolute(objects) ||
    /[\r\n]/u.test(objects) ||
    protectedLocation(objects, blocked) ||
    protectedLocation(common, blocked) ||
    protectedLocation(temporary, [...blocked, common, objects, root])
  )
    throw new InspectionInputError(
      "The checkout's Git objects are unavailable for snapshot transfer.",
    );
  const format = (
    await git.text(root, ["rev-parse", "--show-object-format"], { limit: 64 })
  ).trim();
  if (format !== "sha1" && format !== "sha256")
    throw new InspectionInputError("The checkout uses an unsupported Git object format.");
  const scratch = await NodeFSP.mkdtemp(NodePath.join(temporary, "jones-workspace-snapshot-"));
  try {
    const bare = NodePath.join(scratch, "git");
    await git.bytes(scratch, ["init", "--bare", "--template=", "--object-format=" + format, bare]);
    await NodeFSP.writeFile(NodePath.join(bare, "objects", "info", "alternates"), objects + "\n");
    return await use(bare, scratch);
  } finally {
    // A leftover folder must not turn finished work into a failure.
    await NodeFSP.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function treeEntries(git: Git, root: string, commit: string): Promise<Entry[]> {
  return nul(await git.text(root, ["ls-tree", "-r", "-z", "--full-tree", commit])).map((record) => {
    const tab = record.indexOf("\t");
    const [mode, , id] = record.slice(0, tab).split(" ");
    if (tab < 1 || !mode || !id || !oid.test(id)) throw new Error("Invalid Git tree entry.");
    return { mode, id, path: record.slice(tab + 1) };
  });
}

export function indexEntries(records: string): Entry[] {
  return nul(records).map((record) => {
    const tab = record.indexOf("\t");
    const [mode, id, stage] = record.slice(0, tab).split(" ");
    if (tab < 1 || !mode || !id || !oid.test(id) || stage !== "0")
      throw new InspectionInputError("Resolve index conflicts before exporting this checkout.");
    return { mode, id, path: record.slice(tab + 1) };
  });
}

// Cat-file batches bound expansion and avoid spawning one process per tracked file.
export async function blobSizes(git: Git, root: string, entries: readonly Entry[]) {
  const ids = [
    ...new Set(entries.filter((entry) => entry.mode !== "160000").map((entry) => entry.id)),
  ];
  const sizes = new Map<string, number>();
  if (!ids.length) return sizes;
  const rows = (
    await git.text(root, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], {
      input: ids.join("\n") + "\n",
    })
  )
    .trimEnd()
    .split("\n");
  if (rows.length !== ids.length) throw new Error("Incomplete Git object table.");
  for (const [index, row] of rows.entries()) {
    const [id, kind, rawSize] = row.split(" ");
    const size = Number(rawSize);
    if (id !== ids[index] || !id || kind !== "blob" || !Number.isSafeInteger(size) || size < 0)
      throw new Error("Invalid Git blob metadata.");
    sizes.set(id, size);
  }
  return sizes;
}

export async function visitBlobs(
  git: Git,
  root: string,
  sizes: ReadonlyMap<string, number>,
  visit: (id: string, bytes: Buffer) => void | Promise<void>,
) {
  let batch: Array<readonly [string, number]> = [];
  let bytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    const result = await git.bytes(root, ["cat-file", "--batch"], {
      input: batch.map(([id]) => id).join("\n") + "\n",
      limit: bytes,
    });
    let offset = 0;
    for (const [id, length] of batch) {
      const header = Buffer.from(id + " blob " + length + "\n");
      if (!header.equals(result.subarray(offset, offset + header.length)))
        throw new Error("Invalid Git blob response.");
      const start = offset + header.length;
      offset = start + length + 1;
      if (result[offset - 1] !== 10) throw new Error("Truncated Git blob response.");
      await visit(id, result.subarray(start, offset - 1));
    }
    if (offset !== result.length) throw new Error("Unexpected Git blob response.");
    batch = [];
    bytes = 0;
  };
  for (const [id, length] of sizes) {
    const size = length + 96;
    if (length > MAX_WORKSPACE_BUNDLE_BYTES) throw new Error("Oversized Git blob.");
    if (bytes + size > batchBytes) await flush();
    batch.push([id, length]);
    bytes += size;
  }
  await flush();
}
