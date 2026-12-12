// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- The standalone launcher uses native descriptors and timers.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import type * as NodeStream from "node:stream";

const OPEN_REGULAR = NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;
const MAX_LOG_BYTES = 10 * 1024 * 1024;
const RETAINED_ARCHIVES = 3;
const MAX_PENDING_BYTES = 8 * 1024 * 1024;

export async function prepareServiceLog(logPath: string): Promise<void> {
  const created = await NodeFSP.open(logPath, "wx", 0o600).catch((cause: unknown) => {
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw cause;
  });
  if (created !== undefined) {
    await created.close();
    return;
  }
  const existing = await NodeFSP.lstat(logPath);
  if (!existing.isFile()) throw new Error("Service log destination must be a regular file.");
}

export async function appendServiceLog(logPath: string, contents: string): Promise<void> {
  await prepareServiceLog(logPath);
  const expected = await NodeFSP.lstat(logPath);
  if (!expected.isFile()) throw new Error("Service log destination must be a regular file.");
  const handle = await NodeFSP.open(
    logPath,
    NodeFS.constants.O_WRONLY | NodeFS.constants.O_APPEND | OPEN_REGULAR,
  );
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
      throw new Error("Service log destination changed before append.");
    }
    await handle.writeFile(contents);
  } finally {
    await handle.close();
  }
}

async function openRegular(logPath: string, flags: number) {
  const handle = await NodeFSP.open(logPath, flags | OPEN_REGULAR);
  const stats = await handle.stat().catch(async (cause: unknown) => {
    await handle.close();
    throw cause;
  });
  if (!stats.isFile() || stats.nlink !== 1) {
    await handle.close();
    throw new Error("Service log must be a regular file with one link.");
  }
  return { handle, stats };
}

async function readTail(handle: NodeFSP.FileHandle, size: number, limit: number) {
  const tail = Buffer.allocUnsafe(Math.min(size, limit));
  let offset = 0;
  while (offset < tail.length) {
    const { bytesRead } = await handle.read(
      tail,
      offset,
      tail.length - offset,
      size - tail.length + offset,
    );
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return tail.subarray(0, offset);
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function ignoreMissing(operation: Promise<unknown>): Promise<void> {
  try {
    await operation;
  } catch (cause) {
    if (!missing(cause)) throw cause;
  }
}

/** One asynchronous writer for launcher diagnostics and both child pipes, held under the launcher lease. */
export class BootServiceLog {
  readonly #path: string;
  readonly #file: NodeFSP.FileHandle;
  readonly #limit: number;
  readonly #pendingLimit: number;
  readonly #sources = new Map<NodeStream.Readable, Promise<void>>();
  #pending: Buffer[] = [];
  #bufferedBytes = 0;
  #droppedBytes = 0;
  #draining: Promise<void> | undefined;

  private constructor(
    logPath: string,
    handle: NodeFSP.FileHandle,
    limit: number,
    pendingLimit: number,
  ) {
    this.#path = logPath;
    this.#file = handle;
    this.#limit = limit;
    this.#pendingLimit = pendingLimit;
  }

  /** Bind to the file the manager actually opened, even if the on-disk unit is deferred or stale. */
  static async open(
    logPath: string,
    managerFds: readonly number[] | undefined,
    limits?: { readonly fileBytes: number; readonly pendingBytes: number },
  ): Promise<BootServiceLog | undefined> {
    const { handle, stats } = await openRegular(
      logPath,
      NodeFS.constants.O_RDWR | NodeFS.constants.O_APPEND,
    );
    if (
      managerFds !== undefined &&
      !managerFds.some((fd) => {
        try {
          const inherited = NodeFS.fstatSync(fd);
          return inherited.dev === stats.dev && inherited.ino === stats.ino;
        } catch {
          return false;
        }
      })
    ) {
      await handle.close();
      return undefined;
    }
    const log = new BootServiceLog(
      logPath,
      handle,
      limits?.fileBytes ?? MAX_LOG_BYTES,
      limits?.pendingBytes ?? MAX_PENDING_BYTES,
    );
    await log.#repairHistory().catch(() => undefined);
    return log;
  }

  write(contents: string | Buffer): void {
    const chunk = typeof contents === "string" ? Buffer.from(contents) : contents;
    if (chunk.length === 0) return;
    // Keep draining the child pipes during a slow disk write. Bound queued and in-flight bytes together.
    if (this.#bufferedBytes + chunk.length > this.#pendingLimit) {
      this.#droppedBytes += chunk.length;
    } else {
      this.#pending.push(chunk);
      this.#bufferedBytes += chunk.length;
    }
    this.#draining ??= this.#drain();
  }

  pipe(source: NodeStream.Readable): void {
    const closed = Promise.withResolvers<void>();
    this.#sources.set(source, closed.promise);
    source.once("close", () => {
      this.#sources.delete(source);
      closed.resolve();
    });
    source.on("error", () => undefined);
    source.on("data", (chunk: Buffer) => this.write(chunk));
  }

  async close(finalLine?: string): Promise<void> {
    // Process exit can precede pipe closure. A descendant that retained a pipe must not hold a restart.
    if (this.#sources.size > 0) {
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.all(this.#sources.values()),
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, 250);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
        for (const source of this.#sources.keys()) source.destroy();
      }
    }
    await this.#draining;
    if (finalLine !== undefined) {
      await this.#append(Buffer.from(finalLine)).catch(() => undefined);
    }
    await this.#file.close().catch(() => undefined);
  }

  async #drain(): Promise<void> {
    do {
      const queued = this.#pending;
      const dropped = this.#droppedBytes;
      this.#pending = [];
      this.#droppedBytes = 0;
      for (const chunk of queued) {
        await this.#append(chunk).catch(() => undefined);
        this.#bufferedBytes -= chunk.length;
      }
      if (dropped > 0) {
        await this.#append(
          Buffer.from(
            `\n[service-launcher] Dropped ${dropped} bytes of boot output while the log writer was busy.\n`,
          ),
        ).catch(() => undefined);
      }
    } while (this.#pending.length > 0 || this.#droppedBytes > 0);
    this.#draining = undefined;
  }

  async #append(chunk: Buffer): Promise<void> {
    let size = (await this.#file.stat()).size;
    let offset = 0;
    while (offset < chunk.length) {
      if (size >= this.#limit) {
        await this.#rotate(size);
        size = 0;
      }
      const length = Math.min(this.#limit - size, chunk.length - offset);
      await this.#file.writeFile(chunk.subarray(offset, offset + length));
      size += length;
      offset += length;
    }
  }

  #archive(index: number): string {
    return `${this.#path}.${index}`;
  }

  get #pendingArchive(): string {
    return `${this.#archive(1)}.tmp`;
  }

  async #publishArchive(tail: Buffer, publish: (pending: string) => Promise<void>): Promise<void> {
    const pending = this.#pendingArchive;
    const handle = await NodeFSP.open(pending, "wx", 0o600);
    try {
      try {
        await handle.writeFile(tail);
      } finally {
        await handle.close();
      }
      await publish(pending);
    } finally {
      await ignoreMissing(NodeFSP.unlink(pending)).catch(() => undefined);
    }
  }

  async #rotate(size: number): Promise<void> {
    try {
      const tail = await readTail(this.#file, size, this.#limit);
      await this.#publishArchive(tail, async (pending) => {
        for (let index = RETAINED_ARCHIVES; index > 1; index--) {
          await ignoreMissing(NodeFSP.rename(this.#archive(index - 1), this.#archive(index)));
        }
        await NodeFSP.rename(pending, this.#archive(1));
      });
    } catch {
      // Free space even if the bounded archive could not be published.
    }
    // The manager retains its append descriptors, so preserve the active inode.
    await this.#file.truncate(0);
  }

  async #repairHistory(): Promise<void> {
    await ignoreMissing(NodeFSP.unlink(this.#pendingArchive)).catch(() => undefined);
    const size = (await this.#file.stat()).size;
    if (size > this.#limit) await this.#rotate(size).catch(() => undefined);
    for (let index = 1; index <= RETAINED_ARCHIVES; index++) {
      const path = this.#archive(index);
      const archive = await openRegular(path, NodeFS.constants.O_RDONLY).catch(() => undefined);
      if (archive === undefined) continue;
      try {
        if (archive.stats.size > this.#limit) {
          const tail = await readTail(archive.handle, archive.stats.size, this.#limit);
          await this.#publishArchive(tail, async (pending) => NodeFSP.rename(pending, path));
        }
      } catch {
        // Preserve the previous archive if its bounded replacement could not be published.
      } finally {
        await archive.handle.close().catch(() => undefined);
      }
    }
  }
}
