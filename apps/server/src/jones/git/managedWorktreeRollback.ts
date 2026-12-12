// oxlint-disable effecttsgo/node-builtin-import -- Compare raw Git blobs and file identities, including changes through open descriptors.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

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

// A process can keep writing relative to its cwd after worktree move. Take only named
// leaves, verify the actual bytes acquired, and use rmdir as the guard against arrivals
// after enumeration. Never recursively delete a directory that belonged to the checkout.
export async function drainManagedCheckout(checkout: string, tree: string, gitFile: Buffer) {
  const expected = new Map<string, { mode: string; oid: string }>();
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
    expected.set(name, { mode, oid });
  }
  const saved = await NodeFSP.mkdtemp(NodePath.join(NodePath.dirname(checkout), "files-"));
  const savedDirectories = [saved];
  const removeEmptyDirectories = async () => {
    for (const directory of savedDirectories.reverse()) await NodeFSP.rmdir(directory);
  };
  const moved: Array<{ source: string; target: string; identity: string }> = [];
  const removed: Array<{ directory: string; mode: number }> = [];
  const drain = async (directory: string, prefix: string): Promise<void> => {
    const stat = await NodeFSP.lstat(directory);
    if (!stat.isDirectory() || (await NodeFSP.realpath(directory)) !== directory)
      throw new Error("Redirected rollback directory");
    const names = await NodeFSP.readdir(directory);
    if (!prefix) {
      if (!names.includes(".git")) throw new Error("Missing worktree link");
      names.splice(names.indexOf(".git"), 1);
      names.push(".git");
    }
    for (const name of names) {
      const relative = prefix + name;
      const entry = expected.get(relative);
      const source = NodePath.join(directory, name);
      const target = NodePath.join(saved, relative);
      if (relative !== ".git" && !entry) throw new Error("Unexpected rollback path");
      expected.delete(relative);
      if (entry?.mode === "040000") {
        await NodeFSP.mkdir(target);
        savedDirectories.push(target);
        await drain(source, relative + "/");
        continue;
      }
      if ((await NodeFSP.lstat(source)).isDirectory())
        throw new Error("Directory replaced rollback file");
      await NodeFSP.rename(source, target);
      const leaf = { source, target, identity: "" };
      moved.push(leaf);
      const taken = await NodeFSP.lstat(target, { bigint: true });
      leaf.identity = stamp(taken);
      const mode = taken.isSymbolicLink() ? "120000" : taken.mode & 0o100n ? "100755" : "100644";
      if (
        taken.ino === 0n ||
        (!taken.isFile() && !taken.isSymbolicLink()) ||
        (entry
          ? entry.mode !== mode || !(await matchesBlob(target, taken, entry.oid))
          : !taken.isFile() ||
            taken.size !== BigInt(gitFile.length) ||
            !(await NodeFSP.readFile(target)).equals(gitFile))
      )
        throw new Error("Modified rollback file");
    }
    await NodeFSP.rmdir(directory);
    removed.push({ directory, mode: stat.mode });
  };
  try {
    await drain(checkout, "");
    if (expected.size) throw new Error("Incomplete rollback tree");
    for (const { target, identity } of moved) {
      if (stamp(await NodeFSP.lstat(target, { bigint: true })) !== identity)
        throw new Error("Rollback file changed during removal");
    }
  } catch (cause) {
    // Do not overwrite files recreated by a concurrent writer. A conflict leaves
    // the remaining originals beside the checkout for the caller's retention warning.
    for (const { directory, mode } of removed.reverse()) await NodeFSP.mkdir(directory, { mode });
    for (const { source, target } of moved.reverse()) {
      if ((await NodeFSP.realpath(NodePath.dirname(source))) !== NodePath.dirname(source))
        throw new Error("Redirected rollback destination", { cause });
      await NodeFSP.link(target, source);
      await NodeFSP.unlink(target);
    }
    await removeEmptyDirectories();
    throw cause;
  }
  // Yield between batches on large trees, never between the final identity check
  // and the unlink of that private entry.
  for (const [index, { target, identity }] of moved.entries()) {
    if (index % 128 === 127) await new Promise<void>((resolve) => setImmediate(resolve));
    if (stamp(NodeFS.lstatSync(target, { bigint: true })) !== identity)
      throw new Error("Rollback file changed before unlink");
    NodeFS.unlinkSync(target);
  }
  await removeEmptyDirectories();
}
