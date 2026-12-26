// oxlint-disable effecttsgo/node-builtin-import -- Root and mode enumeration share the native recording-file checks.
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

export async function resolveSuperwhisperRoot({
  platform,
  homeDir,
  overrideDir,
}: {
  readonly platform: string;
  readonly homeDir: string;
  readonly overrideDir?: string | null;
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

  const override = trimmedString(overrideDir);
  if (override !== null) {
    const stats = await readPathStats(NodePath.resolve(override));
    const valid = stats.kind === "ready" && stats.stats.isDirectory();
    return {
      status: valid ? "ready" : "missing",
      recordingsDir: valid ? override : null,
      overrideDir: override,
      candidates: [override],
      message: valid ? null : "The configured Superwhisper recordings folder is unavailable.",
    };
  }

  const candidates: string[] = [];
  for (const candidate of [
    NodePath.join(homeDir, "superwhisper", "recordings"),
    NodePath.join(homeDir, "Documents", "superwhisper", "recordings"),
  ]) {
    const result = await readPathStats(candidate);
    if (result.kind === "ready" && result.stats.isDirectory()) candidates.push(candidate);
  }

  if (candidates.length > 1) {
    return {
      status: "ambiguous",
      recordingsDir: null,
      overrideDir: null,
      candidates,
      message:
        "Multiple Superwhisper recording folders exist. Configure an explicit recordings folder override.",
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
