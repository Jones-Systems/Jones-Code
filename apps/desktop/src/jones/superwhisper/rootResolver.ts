// oxlint-disable effecttsgo/node-builtin-import -- Read the macOS preference and use native recording-file checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { SuperwhisperRootResolution } from "@t3tools/contracts/jones/superwhisper";

import {
  jsonObject,
  readPathStats,
  readRegularFileSafe,
  sameFile,
  sameStatTuple,
  statTuple,
  trimmedString,
  type StatTuple,
} from "./metaParser.ts";

/** Resolves to null without a usable setting, and may reject when it could not be read. */
export type AppFolderDirectoryReader = () => Promise<string | null>;

export function readSuperwhisperAppFolderDirectory(
  execFile: (
    file: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.ExecFileOptionsWithStringEncoding,
    callback: (error: NodeChildProcess.ExecFileException | null, stdout: string) => void,
  ) => void = NodeChildProcess.execFile,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/defaults",
      ["read", "com.superduper.superwhisper", "appFolderDirectory"],
      {
        encoding: "utf8",
        shell: false,
        timeout: 2_000,
        killSignal: "SIGKILL",
        maxBuffer: 16 * 1024,
      },
      (error, stdout) => {
        // `defaults` exits with 1 when the setting does not exist. Anything else says nothing.
        if (error === null) resolve(stdout.replace(/\n$/, ""));
        else if (error.code === 1) resolve(null);
        else reject(error);
      },
    );
  });
}

async function readAppFolderParent(reader: AppFolderDirectoryReader | undefined) {
  try {
    const parent = await reader?.();
    return parent && NodePath.isAbsolute(parent) && !parent.includes("\0") ? parent : null;
  } catch {
    return null;
  }
}

export const defaultRecordingsDirs = (homeDir: string) => [
  NodePath.join(homeDir, "superwhisper", "recordings"),
  NodePath.join(homeDir, "Documents", "superwhisper", "recordings"),
];

/** Whether macOS refuses to list one of these. A folder that is only missing is not refused. */
export async function isMacosAccessMissing(directories: ReadonlyArray<string>): Promise<boolean> {
  for (const directory of directories) {
    try {
      await (await NodeFSP.opendir(directory)).close();
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "EPERM" || code === "EACCES") return true;
    }
  }
  return false;
}

async function isRecordingsDirectory(dir: string) {
  const stats = await readPathStats(dir);
  return stats.kind === "ready" && stats.stats.isDirectory();
}

/**
 * Where Superwhisper records now, for a capture that already waits somewhere, or null when that is
 * not certain. A setting that could not be read must not move it to a default folder.
 */
export async function findCurrentRecordingsDir(
  options: Parameters<typeof resolveSuperwhisperRoot>[0],
): Promise<string | null> {
  const { readAppFolderDirectory } = options;
  let isUnread = false;
  const { recordingsDir } = await resolveSuperwhisperRoot({
    ...options,
    readAppFolderDirectory:
      readAppFolderDirectory &&
      (async () => {
        try {
          return await readAppFolderDirectory();
        } catch (error) {
          isUnread = true;
          throw error;
        }
      }),
  });
  return isUnread || recordingsDir === null ? null : NodePath.resolve(recordingsDir);
}

export async function resolveSuperwhisperRoot({
  platform,
  homeDir,
  overrideDir,
  readAppFolderDirectory,
}: {
  readonly platform: string;
  readonly homeDir: string;
  readonly overrideDir?: string | null;
  readonly readAppFolderDirectory?: AppFolderDirectoryReader | undefined;
}): Promise<SuperwhisperRootResolution> {
  if (platform !== "darwin") {
    return {
      status: "unsupported",
      recordingsDir: null,
      overrideDir: overrideDir ?? null,
      candidates: [],
      message: "Superwhisper recording capture is only available on macOS.",
    };
  }

  // Read on every resolution. A usable override can return while the preference is being read.
  const parentRead = readAppFolderParent(readAppFolderDirectory);
  const override = trimmedString(overrideDir);
  if (override !== null && (await isRecordingsDirectory(NodePath.resolve(override)))) {
    return {
      status: "ready",
      recordingsDir: override,
      overrideDir: override,
      candidates: [override],
      message: null,
    };
  }

  const parent = await parentRead;
  if (parent !== null) {
    // Superwhisper stores the parent of its app folder. A default copy may still exist.
    const expected = NodePath.join(parent, "superwhisper", "recordings");
    const valid = await isRecordingsDirectory(expected);
    return {
      status: valid ? "ready" : "missing",
      recordingsDir: valid ? expected : null,
      overrideDir: override,
      candidates: [expected],
      message: valid ? null : `The Superwhisper recordings folder at ${expected} is unavailable.`,
    };
  }

  if (override !== null) {
    return {
      status: "missing",
      recordingsDir: null,
      overrideDir: override,
      candidates: [override],
      message: "The configured Superwhisper recordings folder is unavailable.",
    };
  }

  const candidates: string[] = [];
  for (const candidate of defaultRecordingsDirs(homeDir)) {
    if (await isRecordingsDirectory(candidate)) candidates.push(candidate);
  }

  if (candidates.length > 1) {
    return {
      status: "ambiguous",
      recordingsDir: null,
      overrideDir: null,
      candidates,
      message:
        "Multiple Superwhisper recording folders exist. In Superwhisper, choose the folder again under Settings → Advanced → Other → App folder location.",
    };
  }

  const recordingsDir = candidates[0] ?? null;
  return {
    status: recordingsDir === null ? "missing" : "ready",
    recordingsDir,
    overrideDir: null,
    candidates,
    message: recordingsDir === null ? "No Superwhisper recordings folder was found." : null,
  };
}

export interface VerifiedModeHintFile {
  readonly name: string;
  readonly stat: StatTuple;
}

export interface SuperwhisperModeHintsRead {
  readonly hints: Map<string, boolean>;
  readonly cacheable: boolean;
  readonly dirStat: StatTuple | null;
  readonly files: ReadonlyArray<VerifiedModeHintFile>;
}

export async function readSuperwhisperModeHintsWithStats(
  recordingsDir: string,
): Promise<SuperwhisperModeHintsRead> {
  const directory = NodePath.resolve(recordingsDir, "..", "modes");
  const hints = new Map<string, boolean>();
  const files: VerifiedModeHintFile[] = [];
  let cacheable = true;

  const directoryStats = await readPathStats(directory);
  if (directoryStats.kind !== "ready" || !directoryStats.stats.isDirectory()) {
    return { hints, cacheable: false, dirStat: null, files: [] };
  }
  const beforeDirStat = statTuple(directoryStats.stats);

  try {
    for (const name of (await NodeFSP.readdir(directory)).sort()) {
      if (!name.endsWith(".json")) continue;
      const file = await readRegularFileSafe(NodePath.join(directory, name), 256 * 1024);
      if (file.kind !== "ready") {
        cacheable = false;
        continue;
      }
      try {
        const mode = jsonObject(JSON.parse(file.bytes.toString("utf8")));
        if (mode === null) {
          cacheable = false;
          continue;
        }
        files.push({ name, stat: file.stat });
        const hasLanguageModelId =
          (trimmedString(mode.languageModelID) ?? trimmedString(mode.languageModelId)) !== null;
        for (const value of [mode.name, mode.key]) {
          const key = trimmedString(value);
          if (key !== null) hints.set(key.toLowerCase(), hasLanguageModelId);
        }
      } catch (error) {
        if (error instanceof SyntaxError) {
          cacheable = false;
          continue;
        }
        throw error;
      }
    }
  } catch {
    return { hints: new Map(), cacheable: false, dirStat: null, files: [] };
  }

  const current = await readPathStats(directory);
  if (
    current.kind !== "ready" ||
    !current.stats.isDirectory() ||
    !sameFile(directoryStats.stats, current.stats)
  ) {
    return { hints: new Map(), cacheable: false, dirStat: null, files: [] };
  }
  const dirUnchanged = sameStatTuple(beforeDirStat, current.stats);
  if (!cacheable || !dirUnchanged) {
    return { hints, cacheable: false, dirStat: null, files: [] };
  }
  return { hints, cacheable: true, dirStat: beforeDirStat, files };
}

export async function readSuperwhisperModeHints(
  recordingsDir: string,
): Promise<Map<string, boolean>> {
  return (await readSuperwhisperModeHintsWithStats(recordingsDir)).hints;
}
