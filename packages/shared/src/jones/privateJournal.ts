// oxlint-disable effecttsgo/node-builtin-import -- Private native journals use ordinary-UID filesystem operations.
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeSqlite from "node:sqlite";

export async function ownedDirectory(directory: string, privateMode = true): Promise<void> {
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await NodeFSP.lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & (privateMode ? 0o077 : 0o022)) !== 0 ||
    (typeof process.getuid === "function" && stat.uid !== process.getuid())
  )
    throw new Error("Private journal directory ownership is unknown.");
  const parent = await NodeFSP.open(NodePath.dirname(directory), "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

export async function readPrivateJson(file: string, limit: number): Promise<unknown | null> {
  const input = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (input === null) return null;
  try {
    const stat = await input.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > limit ||
      (stat.mode & 0o077) !== 0 ||
      (typeof process.getuid === "function" && stat.uid !== process.getuid())
    )
      throw new Error("Private journal file ownership or size is invalid.");
    // A fixed-size read also bounds a file that grows after fstat.
    const bytes = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await input.read(bytes, offset, bytes.length - offset, null);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    if (offset > limit) throw new Error("Private journal exceeds its storage bound.");
    return JSON.parse(bytes.subarray(0, offset).toString("utf8"));
  } finally {
    await input.close();
  }
}

export async function replacePrivateJson(
  file: string,
  value: unknown,
  limit: number,
): Promise<void> {
  const bytes = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(bytes) > limit)
    throw new Error("Private journal exceeds its storage bound.");
  const temporary = NodePath.join(NodePath.dirname(file), `${NodeCrypto.randomUUID()}.tmp`);
  const output = await NodeFSP.open(temporary, "wx", 0o600);
  try {
    try {
      await output.writeFile(bytes);
      await output.sync();
    } finally {
      await output.close();
    }
    await NodeFSP.rename(temporary, file);
    const directory = await NodeFSP.open(NodePath.dirname(file), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await NodeFSP.unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

/**
 * A stop just after `publishPrivateFile` named a finished file leaves it the name it was written
 * under as well, and readers refuse a file with two names. This drops that name, and only that: a
 * file with any other second name keeps it and stays refused.
 */
export function dropScratchName(file: string): void {
  const info = NodeFS.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 2n) return;
  const directory = NodePath.dirname(file);
  const start = `${NodePath.basename(file)}.`;
  for (const name of NodeFS.readdirSync(directory)) {
    if (!name.startsWith(start) || !/^[0-9a-f]{32}$/.test(name.slice(start.length))) continue;
    const scratch = NodePath.join(directory, name);
    const other = NodeFS.lstatSync(scratch, { bigint: true, throwIfNoEntry: false });
    if (other?.ino === info.ino && other.dev === info.dev) NodeFS.rmSync(scratch, { force: true });
  }
}

/**
 * Gives a new file its name only once it is complete, so a full disk or a power cut never leaves a
 * part of it there. Fails with EEXIST when the name is taken.
 *
 * The update helper clears away what an interrupted write leaves beside a record. This holds no
 * activation lock, so that can also happen to a write that is still going on. Then it starts again.
 */
export async function publishPrivateFile(
  file: string,
  content: string,
  mode = 0o600,
  attempts = 3,
): Promise<void> {
  dropScratchName(file);
  // Said before anything is written, so a full disk does not hide it.
  if (NodeFS.lstatSync(file, { throwIfNoEntry: false }))
    throw Object.assign(new Error(`EEXIST: ${file} is there already`), { code: "EEXIST" });
  const scratch = `${file}.${NodeCrypto.randomBytes(16).toString("hex")}`;
  const output = await NodeFSP.open(scratch, "wx", mode);
  try {
    try {
      await output.writeFile(content);
      await output.sync();
    } finally {
      await output.close();
    }
    await NodeFSP.link(scratch, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempts === 1) throw error;
    return await publishPrivateFile(file, content, mode, attempts - 1);
  } finally {
    await NodeFSP.rm(scratch, { force: true });
  }
  const directory = await NodeFSP.open(NodePath.dirname(file), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** Cross-process CAS guard; no shared enrollment or application database is opened. */
export async function withPrivateJournalLock<T>(
  directory: string,
  work: () => Promise<T>,
): Promise<T> {
  const file = NodePath.join(directory, "lock.sqlite");
  await NodeFSP.open(file, "ax", 0o600)
    .then((handle) => handle.close())
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  const stat = await NodeFSP.lstat(file);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o077) !== 0 ||
    (typeof process.getuid === "function" && stat.uid !== process.getuid())
  )
    throw new Error("Private journal lock ownership is unknown.");
  const lock = new NodeSqlite.DatabaseSync(file);
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    return await work();
  } finally {
    lock.close();
  }
}
