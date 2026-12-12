// oxlint-disable effecttsgo/node-builtin-import -- Compare raw Git blobs and file identities, including changes through open descriptors.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { parseIndex } from "../../vcs/gitIndexStat.ts";

const stamp = (stat: NodeFS.BigIntStats) =>
  `${stat.dev}/${stat.ino}/${stat.ctimeNs}/${stat.mtimeNs}/${stat.size}`;

async function matchesBlob(file: string, stat: NodeFS.BigIntStats, oid: string) {
  const hash = NodeCrypto.createHash(oid.length === 64 ? "sha256" : "sha1");
  if (stat.isSymbolicLink()) {
    const target = await NodeFSP.readlink(file, "buffer");
    hash.update(`blob ${target.length}\0`).update(target);
  } else {
    hash.update(`blob ${stat.size}\0`);
    const handle = await NodeFSP.open(
      file,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
    );
    try {
      for await (const chunk of handle.createReadStream({ autoClose: false }))
        hash.update(chunk as Buffer);
    } finally {
      await handle.close();
    }
  }
  return hash.digest("hex") === oid;
}

type Entry = { mode: string; oid: string } | Buffer | "directory";

// Only recognize an ordinary new checkout. Other index formats, additional refs,
// reflog history, worktree config and hook output all require reconciliation.
export async function readManagedRegistration(
  admin: string,
  checkout: string,
  branch: { readonly name: string; readonly startCommit: string },
  lockReason: string,
) {
  const read = async (name: string, limit = 65536) => {
    const file = NodePath.join(admin, name);
    const stat = await NodeFSP.lstat(file);
    if (!stat.isFile() || stat.size > limit || (await NodeFSP.realpath(file)) !== file)
      throw new Error("Unexpected registration file");
    return NodeFSP.readFile(file);
  };
  const head = branch.startCommit;
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error("Unsupported rollback commit");
  const index = await read("index", 64 * 1024 * 1024);
  const parsed = parseIndex(index);
  if (!parsed || index.readUInt32BE(4) !== 2) throw new Error("Unsupported rollback index");
  // A clean status says nothing about extra index extensions (e.g. resolve-undo).
  const last = parsed.entries.at(-1);
  // v2 entries have a 62-byte header, a NUL-terminated path and 8-byte alignment.
  const end = last ? last.offset + Math.ceil((63 + Buffer.byteLength(last.path)) / 8) * 8 : 12;
  if (
    end !== index.length - 20 &&
    (index.toString("utf8", end, end + 4) !== "TREE" ||
      end + 8 + index.readUInt32BE(end + 4) !== index.length - 20)
  )
    throw new Error("Unexpected rollback index extension");
  const log = await read("logs/HEAD");
  const actor = "[^\\r\\n\\t<>]+ <[^\\r\\n\\t<>]*> [0-9]+ [+-][0-9]{4}";
  const initial = new RegExp(
    `^0{40} ${head} ${actor}\\n${head} ${head} ${actor}\\treset: moving to HEAD\\n$`,
  );
  if (!initial.test(log.toString("utf8"))) throw new Error("Unexpected worktree history");
  const expected = new Map<string, Entry>([
    ["HEAD", Buffer.from(`ref: refs/heads/${branch.name}\n`)],
    ["ORIG_HEAD", Buffer.from(`${head}\n`)],
    ["commondir", Buffer.from("../..\n")],
    ["gitdir", Buffer.from(`${NodePath.join(checkout, ".git")}\n`)],
    ["index", index],
    ["locked", Buffer.from(`${lockReason}\n`)],
    ["logs", "directory"],
    ["logs/HEAD", log],
    ["refs", "directory"],
  ]);
  for (const subdir of ["", "refs", "logs"]) {
    const directory = NodePath.join(admin, subdir);
    if (!(await NodeFSP.lstat(directory)).isDirectory())
      throw new Error("Unsafe registration directory");
    for (const name of await NodeFSP.readdir(directory)) {
      if (!expected.has(subdir ? `${subdir}/${name}` : name))
        throw new Error("Unexpected registration contents");
    }
  }
  for (const [name, entry] of expected) {
    if (
      Buffer.isBuffer(entry) &&
      entry !== index &&
      entry !== log &&
      !(await read(name)).equals(entry)
    )
      throw new Error("Modified registration file");
  }
  return async (isolated: string, takeLock: (file: string, target: string) => void) => {
    expected.set("gitdir", Buffer.from(`${NodePath.join(isolated, ".git")}\n`));
    return stageFiles(
      admin,
      expected,
      "locked",
      NodePath.dirname(NodePath.dirname(admin)),
      takeLock,
    );
  };
}

export async function drainManagedCheckout(checkout: string, tree: string, gitFile: Buffer) {
  const expected = new Map<string, Entry>([[".git", gitFile]]);
  for (const record of tree.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    const [mode, type, oid] = record.slice(0, tab).split(" ");
    const name = record.slice(tab + 1);
    if (
      tab < 0 ||
      !mode ||
      !oid ||
      (type !== "blob" && type !== "tree") ||
      name.includes("\uFFFD") ||
      expected.has(name)
    )
      throw new Error("Unsupported rollback tree");
    expected.set(name, type === "tree" ? "directory" : { mode, oid });
  }
  return stageFiles(checkout, expected, ".git", NodePath.dirname(checkout));
}

// A process can keep writing relative to its cwd after worktree move. Take only named
// leaves, verify the actual bytes acquired, and use rmdir as the guard against arrivals
// after enumeration. Never recursively delete either half of a linked checkout.
async function stageFiles(
  root: string,
  expected: Map<string, Entry>,
  last: string,
  parent: string,
  takeLock?: (file: string, target: string) => void,
) {
  const saved = await NodeFSP.mkdtemp(NodePath.join(parent, ".t3-files-"));
  const savedDirectories = [saved];
  const removeEmptyDirectories = async () => {
    for (const directory of savedDirectories.reverse()) await NodeFSP.rmdir(directory);
  };
  const moved: Array<{ source: string; target: string; identity: string }> = [];
  const removed: Array<{ directory: string; mode: number }> = [];
  const checkDirectory = async (directory: string) => {
    const stat = await NodeFSP.lstat(directory);
    if (!stat.isDirectory() || (await NodeFSP.realpath(directory)) !== directory)
      throw new Error("Redirected rollback directory");
    return stat;
  };
  const drain = async (directory: string, prefix: string): Promise<void> => {
    const stat = await checkDirectory(directory);
    const names = await NodeFSP.readdir(directory);
    if (!prefix) {
      if (!names.includes(last)) throw new Error("Missing rollback reservation");
      names.splice(names.indexOf(last), 1);
      names.push(last);
    }
    for (const name of names) {
      const relative = prefix + name;
      const entry = expected.get(relative);
      const source = NodePath.join(directory, name);
      const target = NodePath.join(saved, relative);
      if (!entry) throw new Error("Unexpected rollback path");
      expected.delete(relative);
      if (entry === "directory") {
        await NodeFSP.mkdir(target);
        savedDirectories.push(target);
        await drain(source, relative + "/");
        continue;
      }
      if ((await NodeFSP.lstat(source)).isDirectory())
        throw new Error("Directory replaced rollback file");
      if (relative === last && takeLock) takeLock(source, target);
      else await NodeFSP.rename(source, target);
      const leaf = { source, target, identity: "" };
      moved.push(leaf);
      const taken = await NodeFSP.lstat(target, { bigint: true });
      leaf.identity = stamp(taken);
      const mode = taken.isSymbolicLink() ? "120000" : taken.mode & 0o100n ? "100755" : "100644";
      if (
        taken.ino === 0n ||
        (!taken.isFile() && !taken.isSymbolicLink()) ||
        (Buffer.isBuffer(entry)
          ? !taken.isFile() ||
            taken.size !== BigInt(entry.length) ||
            !(await NodeFSP.readFile(target)).equals(entry)
          : entry.mode !== mode || !(await matchesBlob(target, taken, entry.oid)))
      )
        throw new Error("Modified rollback file");
    }
    await NodeFSP.rmdir(directory);
    removed.push({ directory, mode: stat.mode });
  };
  const restore = async () => {
    // A writer may have recreated logs/ with a backup. Recover each independent
    // entry even when a conflicting leaf or redirect blocks part of the tree.
    const conflicts: unknown[] = [];
    for (const { directory, mode } of removed.reverse()) {
      try {
        await checkDirectory(NodePath.dirname(directory));
        await NodeFSP.mkdir(directory, { mode }).catch((cause: unknown) => {
          if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
        });
        await checkDirectory(directory);
      } catch (cause) {
        conflicts.push(cause);
      }
    }
    for (const { source, target } of moved.reverse()) {
      try {
        await checkDirectory(NodePath.dirname(target));
        await checkDirectory(NodePath.dirname(source));
        // Linking is exclusive and preserves edits through an open descriptor.
        await NodeFSP.link(target, source);
        await NodeFSP.unlink(target);
      } catch (cause) {
        conflicts.push(cause);
      }
    }
    if (conflicts.length)
      throw new AggregateError(conflicts, `Rollback conflicts retained in "${saved}"`);
    await removeEmptyDirectories();
  };
  const verify = async () => {
    for (const { target, identity } of moved) {
      if (stamp(await NodeFSP.lstat(target, { bigint: true })) !== identity)
        throw new Error("Rollback file changed during removal");
    }
  };
  try {
    await drain(root, "");
    if (expected.size) throw new Error("Incomplete rollback tree");
    await verify();
  } catch (cause) {
    await restore();
    throw cause;
  }
  // Yield between batches on large trees, never between the final identity check
  // and the unlink of that private entry.
  const discard = async () => {
    for (const [index, { target, identity }] of moved.entries()) {
      if (index % 128 === 127) await new Promise<void>((resolve) => setImmediate(resolve));
      if (stamp(NodeFS.lstatSync(target, { bigint: true })) !== identity)
        throw new Error("Rollback file changed before unlink");
      NodeFS.unlinkSync(target);
    }
    await removeEmptyDirectories();
  };
  return { saved, verify, restore, discard };
}
