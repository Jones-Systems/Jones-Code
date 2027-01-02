// oxlint-disable effecttsgo/node-builtin-import -- Small desktop state files are replaced in one step with Node filesystem I/O.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/** What the file holds, or null when it is missing or broken. */
export async function readStateFile(path: string | undefined): Promise<unknown> {
  if (path === undefined) return null;
  try {
    return JSON.parse(await NodeFSP.readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/** Saves what `snapshot` returns, replacing the file in one step so a crash never leaves half. */
export function makeStateFile(path: string | undefined, snapshot: () => unknown) {
  let writeChain = Promise.resolve();
  let writeSeq = 0;
  let dirty = false;
  let writeError: string | null = null;

  const write = async () => {
    if (path === undefined || !dirty) return;
    dirty = false;
    const contents = JSON.stringify(snapshot(), null, 2);
    const temporary = `${path}.${process.pid}.${++writeSeq}.tmp`;
    try {
      await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
      await NodeFSP.writeFile(temporary, contents, "utf8");
      await NodeFSP.rename(temporary, path);
      writeError = null;
    } catch (error) {
      // The next write, or the one at quit, holds these entries too.
      dirty = true;
      writeError = (error as NodeJS.ErrnoException).code ?? "unknown";
      await NodeFSP.rm(temporary, { force: true }).catch(() => undefined);
    }
  };

  return {
    save(): void {
      if (path === undefined) return;
      dirty = true;
      writeChain = writeChain.then(write);
    },
    /** Waits until everything is saved. Resolves to the error code if it could not be. */
    async flush(): Promise<string | null> {
      await writeChain;
      if (dirty) await (writeChain = writeChain.then(write));
      return writeError;
    },
  };
}
