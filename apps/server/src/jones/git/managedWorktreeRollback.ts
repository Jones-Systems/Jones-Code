// oxlint-disable effecttsgo/node-builtin-import -- Compare raw Git blobs and file identities, including changes through open descriptors.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { parseIndex } from "../../vcs/gitIndexStat.ts";

const identity = (stat: NodeFS.BigIntStats) => `${stat.dev}/${stat.ino}/${stat.birthtimeNs}`;
const stamp = (stat: NodeFS.BigIntStats) =>
  `${identity(stat)}/${stat.ctimeNs}/${stat.mtimeNs}/${stat.size}`;

// Keep the event loop responsive even when every step in a cleanup pass is synchronous.
async function* inBatches<T>(entries: Iterable<T>) {
  let count = 0;
  for (const entry of entries) {
    if (++count % 128 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    yield entry;
  }
}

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
  return (isolated: string, tree: string, gitFile: Buffer, confirmLock: (file: string) => void) => {
    expected.set("gitdir", Buffer.from(`${NodePath.join(isolated, ".git")}\n`));
    // Neither half may move on the strength of its own pointer alone. Bind both
    // views once, including for recursive visits and recovery after an abort.
    function checkPair(): void {
      registration.checkOwnership();
      files.checkOwnership();
    }
    const registration = prepareFiles(
      admin,
      expected,
      { last: "locked", confirmLock },
      NodePath.dirname(NodePath.dirname(admin)),
      checkPair,
    );
    const files = prepareFiles(
      isolated,
      checkoutEntries(tree, gitFile),
      { last: ".git" },
      NodePath.dirname(isolated),
      checkPair,
    );
    // Reserve both roots before publishing anything. Keep the private links until
    // the original registration and checkout point to one another again.
    const restore = async () => {
      if (!registration.saved && !files.saved) return;
      const conflicts: unknown[] = [];
      try {
        registration.reserve();
        files.reserve();
        await registration.restore(conflicts);
        await files.restore(conflicts);
        checkPair();
        await registration.release(conflicts);
        await files.release(conflicts);
      } catch (cause) {
        conflicts.push(cause);
      }
      if (conflicts.length)
        throw new AggregateError(
          conflicts,
          `Rollback conflicts retained in ${[registration.saved, files.saved].filter(Boolean).join(", ")}`,
        );
    };
    return { registration, files, checkPair, restore };
  };
}

function checkoutEntries(tree: string, gitFile: Buffer) {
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
  return expected;
}

// A process can keep writing relative to its cwd after worktree move. Take only named
// leaves, verify the actual bytes acquired, and use rmdir as the guard against arrivals
// after enumeration. Never recursively delete either half of a linked checkout.
function prepareFiles(
  root: string,
  expected: Map<string, Entry>,
  reservation: { last: ".git" } | { last: "locked"; confirmLock: (file: string) => void },
  parent: string,
  checkPair: () => void,
) {
  const { last } = reservation;
  const marker = NodePath.join(root, last);
  let saved = "";
  const savedDirectories: string[] = [];
  const moved = new Map<string, { target: string; id: string; stamp: string; restored: boolean }>();
  const removed: Array<{ directory: string; mode: number }> = [];
  let removedRootMode: number | undefined;
  const directories = new Map<string, string>();
  const base = NodePath.dirname(root);
  const directoryStat = (directory: string) => {
    const stat = NodeFS.lstatSync(directory, { bigint: true });
    if (!stat.isDirectory() || !stat.ino || NodeFS.realpathSync.native(directory) !== directory)
      throw new Error("Unsafe rollback directory");
    return stat;
  };
  const pinDirectory = (directory: string) => {
    directories.set(directory, identity(directoryStat(directory)));
  };
  for (const directory of new Set([parent, base, root])) pinDirectory(directory);
  const checkDirectory = (directory: string) => {
    const stat = directoryStat(directory);
    if (identity(stat) !== directories.get(directory))
      throw new Error("Replaced rollback directory");
    return Number(stat.mode);
  };
  const checkRoot = () => {
    checkDirectory(base);
    checkDirectory(root);
  };
  const checkSaved = (directory: string) => {
    checkDirectory(parent);
    checkDirectory(saved);
    if (directory !== saved) checkDirectory(directory);
  };
  const removeEmptyDirectories = async () => {
    for await (const directory of inBatches(savedDirectories.reverse())) {
      checkPair();
      checkSaved(directory);
      if (directory !== saved) checkDirectory(NodePath.dirname(directory));
      NodeFS.rmdirSync(directory);
      if (directory === saved) saved = "";
    }
  };
  // Directory changes are expected while draining. The reciprocal links, branch
  // and lock must still be the original files, whether staged or already restored.
  const ownership = new Map(
    (last === ".git" ? [".git"] : ["gitdir", "commondir", "HEAD", "locked"]).map((name) => {
      const source = NodePath.join(root, name);
      return [
        source,
        { value: expected.get(name), id: identity(NodeFS.lstatSync(source, { bigint: true })) },
      ];
    }),
  );
  const checkOwnership = () => {
    if (saved) checkSaved(saved);
    if (removedRootMode !== undefined) {
      checkDirectory(base);
      if (NodeFS.lstatSync(root, { throwIfNoEntry: false }))
        throw new Error("Reused rollback root");
    } else checkRoot();
    // Linking the original lock changes ctime. After that transition ownership
    // follows its pinned inode and contents through staging and restoration.
    if (reservation.last === "locked" && !moved.has(marker)) reservation.confirmLock(marker);
    for (const [source, { value, id }] of ownership) {
      const entry = moved.get(source);
      const leaf = entry?.restored ? undefined : entry;
      if (leaf && NodeFS.lstatSync(source, { throwIfNoEntry: false }))
        throw new Error("Occupied rollback registration");
      const file = leaf?.target ?? source;
      const stat = NodeFS.lstatSync(file, { bigint: true });
      if (
        !stat.isFile() ||
        !stat.ino ||
        identity(stat) !== id ||
        !Buffer.isBuffer(value) ||
        stat.size !== BigInt(value.length) ||
        !NodeFS.readFileSync(file).equals(value)
      )
        throw new Error("Changed rollback registration");
    }
  };
  const observed = new Map<string, string>();
  const visit = async (directory: string, prefix: string): Promise<void> => {
    checkDirectory(directory);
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
      // An await can leave the same names pointing at another checkout. Recheck
      // both sides and claim the destination exclusively in this turn. Separate
      // filesystem calls still cannot exclude a concurrent OS rename.
      checkPair();
      if (directory !== root) {
        checkDirectory(directory);
        checkDirectory(NodePath.dirname(target));
      }
      if (entry === "directory") {
        checkDirectory(source);
        NodeFS.mkdirSync(target);
        pinDirectory(target);
        savedDirectories.push(target);
        await visit(source, relative + "/");
        continue;
      }
      const current = NodeFS.lstatSync(source, { bigint: true });
      if (stamp(current) !== observed.get(source)) throw new Error("Replaced rollback file");
      observed.delete(source);
      NodeFS.linkSync(source, target);
      const id = identity(current);
      if (
        identity(NodeFS.lstatSync(source, { bigint: true })) !== id ||
        identity(NodeFS.lstatSync(target, { bigint: true })) !== id
      )
        throw new Error("Changed rollback link");
      NodeFS.unlinkSync(source);
      const leaf = { target, id, stamp: "", restored: false };
      moved.set(source, leaf);
      const taken = await NodeFSP.lstat(target, { bigint: true });
      if (identity(taken) !== id) throw new Error("Replaced staged file");
      leaf.stamp = stamp(taken);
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
    checkPair();
    checkDirectory(NodePath.dirname(directory));
    const mode = checkDirectory(directory);
    NodeFS.rmdirSync(directory);
    if (!prefix) removedRootMode = mode;
    else removed.push({ directory, mode });
  };
  const drain = async () => {
    checkPair();
    // Pin every expected child before enumeration. A later lstat alone could
    // accept a replacement that arrived while reading names or staging a sibling.
    for (const [relative, entry] of expected) {
      const source = NodePath.join(root, relative);
      checkDirectory(NodePath.dirname(source));
      const stat = await NodeFSP.lstat(source, { bigint: true });
      if (!stat.ino) throw new Error("Missing rollback identity");
      if (entry === "directory" && stat.isDirectory()) directories.set(source, identity(stat));
      else if (entry !== "directory" && (stat.isFile() || stat.isSymbolicLink()))
        observed.set(source, stamp(stat));
      else throw new Error("Unexpected rollback entry type");
    }
    checkPair();
    checkDirectory(parent);
    saved = NodeFS.mkdtempSync(NodePath.join(parent, ".t3-files-"));
    pinDirectory(saved);
    savedDirectories.push(saved);
    await visit(root, "");
    if (expected.size) throw new Error("Incomplete rollback tree");
    await verify();
  };
  const reserve = () => {
    checkPair();
    if (removedRootMode !== undefined) {
      // Even an empty EEXIST here belongs to somebody else.
      NodeFS.mkdirSync(root, { mode: removedRootMode });
      pinDirectory(root);
      removedRootMode = undefined;
    }
    checkRoot();
  };
  const restore = async (conflicts: unknown[]) => {
    // A writer may have recreated logs/ with a backup. Recover each independent
    // entry even when a conflicting leaf or redirect blocks part of the tree.
    for await (const { directory, mode } of inBatches(removed.reverse())) {
      checkPair();
      try {
        checkDirectory(NodePath.dirname(directory));
        try {
          NodeFS.mkdirSync(directory, { mode });
        } catch (cause) {
          if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
        }
        pinDirectory(directory);
      } catch (cause) {
        conflicts.push(cause);
      }
    }
    for await (const [source, leaf] of inBatches(moved)) {
      const { target } = leaf;
      checkPair();
      try {
        checkSaved(NodePath.dirname(target));
        checkDirectory(NodePath.dirname(source));
        if (identity(NodeFS.lstatSync(target, { bigint: true })) !== leaf.id)
          throw new Error("Replaced staged file");
        // Linking is exclusive and preserves edits through an open descriptor.
        // Publish the reservation last, without yielding after the reciprocal check.
        NodeFS.linkSync(target, source);
        leaf.restored = true;
      } catch (cause) {
        if (ownership.has(source) || (last === "locked" && NodePath.dirname(source) === root))
          throw cause;
        conflicts.push(cause);
      }
    }
  };
  const release = async (conflicts: unknown[]) => {
    for await (const [source, { target, id, restored }] of inBatches(moved)) {
      if (!restored) continue;
      checkPair();
      try {
        checkSaved(NodePath.dirname(target));
        checkDirectory(NodePath.dirname(source));
        if (
          identity(NodeFS.lstatSync(source, { bigint: true })) !== id ||
          identity(NodeFS.lstatSync(target, { bigint: true })) !== id
        )
          throw new Error("Replaced restored file");
        NodeFS.unlinkSync(target);
      } catch (cause) {
        conflicts.push(cause);
      }
    }
    await removeEmptyDirectories().catch((cause: unknown) => conflicts.push(cause));
  };
  const verify = async () => {
    for (const { target, stamp: expectedStamp } of moved.values()) {
      const stat = await NodeFSP.lstat(target, { bigint: true });
      checkSaved(NodePath.dirname(target));
      if (stamp(stat) !== expectedStamp) throw new Error("Rollback file changed during removal");
    }
    checkPair();
  };
  // Yield between batches on large trees, never between the final identity check
  // and the unlink of that private entry.
  const discard = async () => {
    for await (const [source, { target, stamp: expectedStamp }] of inBatches(moved)) {
      checkPair();
      checkSaved(NodePath.dirname(target));
      if (stamp(NodeFS.lstatSync(target, { bigint: true })) !== expectedStamp)
        throw new Error("Rollback file changed before unlink");
      NodeFS.unlinkSync(target);
      ownership.delete(source);
    }
    await removeEmptyDirectories();
  };
  return {
    get saved() {
      return saved;
    },
    drain,
    verify,
    reserve,
    checkOwnership,
    restore,
    release,
    discard,
  };
}
