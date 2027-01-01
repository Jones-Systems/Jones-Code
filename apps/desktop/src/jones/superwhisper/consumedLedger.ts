// oxlint-disable effecttsgo/node-builtin-import -- Persisting the consumed recording ledger uses Node filesystem I/O.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  isSuperwhisperKeyInThread,
  type SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";

type ConsumedSuperwhisperOutcome = "delivered" | "cancelled" | "held" | "expired";

interface ConsumedSuperwhisperRecording {
  readonly rootDir: string;
  readonly folderId: string;
  readonly folderKey: string;
  readonly metaSha256: string | null;
  readonly consumedAt: string;
  readonly outcome: ConsumedSuperwhisperOutcome;
  /** The thread, draft or question it was captured for. Older entries lack it. */
  readonly targetKey?: string | undefined;
}

interface PersistedConsumedLedger {
  readonly version: 1;
  readonly lastAutoSent: ConsumedSuperwhisperRecording | null;
  readonly entries: ReadonlyArray<ConsumedSuperwhisperRecording>;
}

const MAX_CONSUMED_ENTRIES = 128;
const VALID_OUTCOMES = new Set<string>(["delivered", "cancelled", "held", "expired"]);

function normalizeRoot(rootDir: string): string {
  return NodePath.resolve(rootDir);
}

function rootFolderKey(rootDir: string, folderId: string): string {
  return `${normalizeRoot(rootDir)}\0${folderId}`;
}

function parseEntry(value: unknown): ConsumedSuperwhisperRecording | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.rootDir !== "string" ||
    candidate.rootDir.length === 0 ||
    typeof candidate.folderId !== "string" ||
    candidate.folderId.length === 0 ||
    typeof candidate.folderKey !== "string" ||
    candidate.folderKey.length === 0 ||
    typeof candidate.consumedAt !== "string" ||
    candidate.consumedAt.length === 0 ||
    typeof candidate.outcome !== "string" ||
    !VALID_OUTCOMES.has(candidate.outcome) ||
    (candidate.metaSha256 !== null && typeof candidate.metaSha256 !== "string")
  ) {
    return null;
  }
  return {
    rootDir: normalizeRoot(candidate.rootDir),
    folderId: candidate.folderId,
    folderKey: candidate.folderKey,
    metaSha256: candidate.metaSha256,
    consumedAt: candidate.consumedAt,
    outcome: candidate.outcome as ConsumedSuperwhisperOutcome,
    targetKey: typeof candidate.targetKey === "string" ? candidate.targetKey : undefined,
  };
}

function matchesEntry(
  entry: ConsumedSuperwhisperRecording,
  rootDir: string,
  folderId: string,
  key?: string,
): boolean {
  return (
    (entry.rootDir === rootDir && entry.folderId === folderId) ||
    (key !== undefined && entry.folderKey === key)
  );
}

export async function loadConsumedLedger(stateFilePath?: string) {
  const entries: ConsumedSuperwhisperRecording[] = [];
  const byFolderKey = new Map<string, ConsumedSuperwhisperRecording>();
  const byRootFolder = new Map<string, ConsumedSuperwhisperRecording>();
  let lastAutoSent: ConsumedSuperwhisperRecording | null = null;

  const rebuildIndexes = () => {
    byFolderKey.clear();
    byRootFolder.clear();
    for (const entry of entries) {
      byFolderKey.set(entry.folderKey, entry);
      byRootFolder.set(rootFolderKey(entry.rootDir, entry.folderId), entry);
    }
  };

  const upsert = (raw: ConsumedSuperwhisperRecording) => {
    const entry: ConsumedSuperwhisperRecording = {
      ...raw,
      rootDir: normalizeRoot(raw.rootDir),
    };
    const existingIndex = entries.findIndex(
      (item) =>
        item.folderKey === entry.folderKey ||
        (item.rootDir === entry.rootDir && item.folderId === entry.folderId),
    );
    if (existingIndex !== -1) entries.splice(existingIndex, 1);
    entries.push(entry);
    while (entries.length > MAX_CONSUMED_ENTRIES) {
      entries.shift();
    }
    if (entry.outcome === "delivered") {
      lastAutoSent = entry;
    }
    rebuildIndexes();
  };

  if (stateFilePath !== undefined) {
    try {
      const raw = await NodeFSP.readFile(stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedConsumedLedger> | null;
      if (parsed && parsed.version === 1) {
        if (Array.isArray(parsed.entries)) {
          for (const item of parsed.entries) {
            const entry = parseEntry(item);
            if (entry) upsert(entry);
          }
        }
        const persistedLast = parseEntry(parsed.lastAutoSent);
        if (persistedLast && persistedLast.outcome === "delivered") {
          lastAutoSent = persistedLast;
        }
      }
    } catch {
      // Missing or corrupted ledger files start cleanly without blocking capture.
    }
  }

  let writeChain = Promise.resolve();
  let writeSeq = 0;
  let dirty = false;
  let writeError: string | null = null;

  const writeSnapshot = async () => {
    if (stateFilePath === undefined || !dirty) return;
    dirty = false;
    const payload: PersistedConsumedLedger = {
      version: 1,
      lastAutoSent,
      entries: [...entries],
    };
    const temporary = `${stateFilePath}.${process.pid}.${++writeSeq}.tmp`;
    try {
      await NodeFSP.mkdir(NodePath.dirname(stateFilePath), { recursive: true });
      await NodeFSP.writeFile(temporary, JSON.stringify(payload, null, 2), "utf8");
      await NodeFSP.rename(temporary, stateFilePath);
      writeError = null;
    } catch (error) {
      // The next write, or the one at quit, holds these entries too.
      dirty = true;
      writeError = (error as NodeJS.ErrnoException).code ?? "unknown";
      await NodeFSP.rm(temporary, { force: true }).catch(() => undefined);
    }
  };

  const scheduleWrite = () => {
    if (stateFilePath === undefined) return;
    dirty = true;
    writeChain = writeChain.then(writeSnapshot);
  };

  const find = (rootDir: string, folderId: string, key?: string) => {
    const root = normalizeRoot(rootDir);
    if (lastAutoSent && matchesEntry(lastAutoSent, root, folderId, key)) return lastAutoSent;
    return (
      (key === undefined ? undefined : byFolderKey.get(key)) ??
      byRootFolder.get(rootFolderKey(root, folderId))
    );
  };

  return {
    /** Whether its transcript was sent, which can only happen once. */
    isSent(rootDir: string, folderId: string, key?: string): boolean {
      return find(rootDir, folderId, key)?.outcome === "delivered";
    },
    /** Whether a capture of it ended in any way. */
    isConsumed(rootDir: string, folderId: string, key: string): boolean {
      return find(rootDir, folderId, key) !== undefined;
    },
    /** Whether it expired while another thread than that of `target` was capturing it. */
    isExpiredForOther(
      rootDir: string,
      folderId: string,
      key: string,
      target: SuperwhisperTarget,
    ): boolean {
      const entry = find(rootDir, folderId, key);
      return (
        entry?.outcome === "expired" && !isSuperwhisperKeyInThread(entry.targetKey ?? "", target)
      );
    },
    record(entry: ConsumedSuperwhisperRecording): void {
      upsert(entry);
      scheduleWrite();
    },
    /** Waits until everything is saved. Resolves to the error code if it could not be. */
    async flush(): Promise<string | null> {
      await writeChain;
      if (dirty) await (writeChain = writeChain.then(writeSnapshot));
      return writeError;
    },
  };
}
