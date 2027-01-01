import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
// oxlint-disable effecttsgo/node-builtin-import -- readdir with file types avoids an lstat per child
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  DirItem,
  FileItem,
  FileFinder as FileFinderType,
  GrepCursor,
  GrepMatch,
  MixedItem,
  Result,
  WatchEvent,
  WatchUnsubscribe,
} from "@ff-labs/fff-node";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type {
  ProjectEntry,
  ProjectEntryKind,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesResult,
} from "@t3tools/contracts/project";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { PROJECT_FAVICON_EXTENSIONS, isProjectFaviconPath } from "@t3tools/shared/projectFavicon";
import { scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

import { CurrentProbeOwner, WorkspaceSearchProbe } from "../serverCompute/searchProbeClient.ts";
import {
  PROBE_LIMITS,
  probeFailure,
  type SearchGitProbeFailure,
} from "../serverCompute/searchProbeProtocol.ts";
import {
  type IgnoreDecision,
  type IgnoreFile,
  globBytes,
  parseIgnoreFile,
} from "../../workspace/IgnorePatterns.ts";

// fff-node stays external to the CLI bundle because it dlopens a native
// library. A static `import` of an external package is a hard error inside a
// Node single-executable (only built-ins resolve there), so load it through
// `require`, which reads from the real filesystem in every runtime.
const requireForFff = NodeModule.createRequire(import.meta.url);
const encodeReincludedPaths = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
// Resolve through the filesystem, including the repository's ASAR/native-loading patch.
// Refuse an accidentally substituted package before creating any finder.
let packageDirectory = NodePath.dirname(requireForFff.resolve("@ff-labs/fff-node"));
let pinned = false;
for (let depth = 0; depth < 4; depth++) {
  try {
    const metadata = JSON.parse(
      NodeFS.readFileSync(NodePath.join(packageDirectory, "package.json"), "utf8"),
    ) as {
      name?: string;
      version?: string;
    };
    if (metadata.name === "@ff-labs/fff-node") {
      pinned = metadata.version === "0.11.0";
      break;
    }
  } catch {
    /* The resolved JS entry may be nested below the package root. */
  }
  packageDirectory = NodePath.dirname(packageDirectory);
}
if (!pinned) throw new Error("Unsupported workspace native package.");
const { FileFinder } = requireForFff("@ff-labs/fff-node") as typeof import("@ff-labs/fff-node");

// A glob intersects existing extension constraints; fff ORs bare `*.ext` constraints together.
const IMAGE_SEARCH_CONSTRAINT = `**/*.{${PROJECT_FAVICON_EXTENSIONS.map((extension) =>
  extension.slice(1).replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`),
).join(",")}}`;

// fff 0.11 disables filename fallback above this match count per base/overflow segment.
const FFF_FILENAME_FALLBACK_MAX_MATCHES = 15_000;

const WORKSPACE_INDEX_MAX_ENTRIES = 25_000;
const WORKSPACE_INDEX_PAGE_SIZE = WORKSPACE_INDEX_MAX_ENTRIES + 2;
const WORKSPACE_INDEX_SCAN_TIMEOUT = "15 seconds";
const WORKSPACE_INDEX_SCAN_TIMEOUT_MS = 15_000;
const PASSIVE_REFRESH_INTERVAL_MS = 60_000;
// A read that finds a replacement warming does not wait longer than this to learn it is ready.
const REPLACEMENT_READINESS_WAIT = "20 millis";
const CONTENT_SEARCH_MAX_MATCHES_PER_FILE = 100;
// The budget for one extra native check of a page, as for the page itself.
const CONTENT_SEARCH_TIME_BUDGET_MS = 250;
// fff's lineContent cap; matches past it are reported without ranges.
const CONTENT_LINE_MAX_LENGTH = 512;
const SYMLINK_SCAN_CONCURRENCY = 16;
// A scan no watcher can invalidate is reused this long, so typing does not rescan every folder.
const UNWATCHED_SYMLINK_SCAN_TTL_MS = 2_000;
// A rescan that outlasts this leaves the read on the previous scan.
const SYMLINK_RESCAN_WAIT = "5 millis";
// Each page is a synchronous native call; small pages let searches run between them.
const SYMLINK_DIRECTORY_PAGE_SIZE = 1_000;

import type {
  WorkspaceSearchIndex,
  WorkspaceSearchIndexVariant,
} from "../../workspace/WorkspaceSearchIndex.ts";
export type { WorkspaceSearchIndex } from "../../workspace/WorkspaceSearchIndex.ts";
import {
  WorkspaceSearchIndexCreateFailed,
  WorkspaceSearchIndexScanTimedOut,
  WorkspaceSearchIndexSearchFailed,
  WorkspaceSearchIndexRefreshFailed,
  WorkspaceSearchIndexDestroyFailed,
} from "../serverCompute/workspaceErrors.ts";
import { collectContentSearchPages } from "./contentSearchPages.ts";
import {
  splitWholeWordQuery,
  codePointAt,
  codePointBefore,
  escapeRegExp,
  foldCaseForLiteralSearch,
  foldsCase,
  GIT_GREP_CRLF_REGEX_PREFIX,
  gitGrepQuery,
  isGrepFilterWord,
  isPlainGrepFilterWord,
  WORD_CHARACTER,
} from "./contentSearchWords.ts";

type SearchEvidence = Pick<WorkspaceSearchIndexSearchFailed, "queryLength" | "pageSize">;

// Only the host separator becomes `/`: on POSIX `\` is a file name character.
function toPosixPath(input: string, hostIsWindows: boolean): string {
  return hostIsWindows ? input.replaceAll("\\", "/") : input;
}

function trimDirectorySeparator(input: string): string {
  return input.endsWith("/") ? input.slice(0, -1) : input;
}

function parentPathOf(input: string): string | undefined {
  const separatorIndex = input.lastIndexOf("/");
  return separatorIndex === -1 ? undefined : input.slice(0, separatorIndex);
}

function toProjectEntry(item: MixedItem, hostIsWindows: boolean): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.item.relativePath, hostIsWindows));
  if (!normalizedPath) {
    return null;
  }

  return {
    path: normalizedPath,
    kind: item.type,
  };
}

function toFileEntry(item: FileItem, hostIsWindows: boolean): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.relativePath, hostIsWindows));
  return normalizedPath ? { path: normalizedPath, kind: "file" } : null;
}

function toDirectoryEntry(item: DirItem, hostIsWindows: boolean): ProjectEntry | null {
  const normalizedPath = trimDirectorySeparator(toPosixPath(item.relativePath, hostIsWindows));
  return normalizedPath ? { path: normalizedPath, kind: "directory" } : null;
}

function isLoneFuzzyPath(query: string): boolean {
  const trimmed = query.trim();
  return (
    !/\s/u.test(trimmed) &&
    (trimmed.startsWith("/") || (trimmed.endsWith("/") && !/^[*!\\]/u.test(trimmed)))
  );
}

type SearchPage<I> = { readonly items: ReadonlyArray<I>; readonly totalMatched: number };

function mapFileSearchResult(
  result: SearchPage<FileItem>,
  limit: number,
  hostIsWindows: boolean,
  imageOnly = false,
): ProjectSearchEntriesResult {
  const entries = result.items.flatMap((item) => {
    const entry = toFileEntry(item, hostIsWindows);
    return entry && (!imageOnly || isProjectFaviconPath(entry.path)) ? [entry] : [];
  });
  return {
    entries: entries.slice(0, limit),
    truncated: entries.length > limit || result.totalMatched > result.items.length,
  };
}

function mapDirectorySearchResult(
  result: SearchPage<DirItem>,
  limit: number,
  hostIsWindows: boolean,
): ProjectSearchEntriesResult {
  const entries = result.items.flatMap((item) => {
    const entry = toDirectoryEntry(item, hostIsWindows);
    return entry ? [entry] : [];
  });
  const rootDirectoryCount = result.items.some((item) => item.relativePath.length === 0) ? 1 : 0;
  return {
    entries: entries.slice(0, limit),
    truncated: result.totalMatched - rootDirectoryCount > limit,
  };
}

function mapMixedSearchResult(
  result: SearchPage<MixedItem>,
  limit: number,
  hostIsWindows: boolean,
): { readonly entries: ProjectEntry[]; readonly truncated: boolean } {
  const entries: ProjectEntry[] = [];
  for (const item of result.items) {
    const entry = toProjectEntry(item, hostIsWindows);
    if (entry) {
      entries.push(entry);
    }
    if (entries.length >= limit) {
      break;
    }
  }

  const rootDirectoryCount = result.items.some(
    (item) => item.type === "directory" && item.item.relativePath.length === 0,
  )
    ? 1
    : 0;
  return {
    entries,
    truncated: result.totalMatched - rootDirectoryCount > limit,
  };
}

function insertRegexFlags(query: string, flags: string): string {
  const words = [...query.matchAll(/\S+/g)];
  // Keep leading file filters intact so fff still parses them as filters.
  const searchWord = words.find(
    ([word]) => isLonePathSearchWord(word, words.length) || !isGrepFilterWord(word),
  );
  if (!searchWord) return query;
  const flag = isGrepFilterWord(`${flags}${searchWord[0]}`) ? String.raw`\x00{0}${flags}` : flags;
  return `${query.slice(0, searchWord.index)}${flag}${query.slice(searchWord.index)}`;
}

// Keep internal CRLF flags out of the regex error shown to the user.
function stripInternalRegexFlags(error: string): string {
  return error.replaceAll("(?Ri)", "(?i)").replaceAll("(?R)", "");
}

const SIGNIFICANT_REGEX_WHITESPACE = /^ | $|  |\t/;

// fff trims and joins search words with one space before compiling a regex. Encode significant
// spaces and tabs in each search run while keeping file filter words separate, except in extended
// mode, escapes or braced syntax like a{1, 2}.
function preserveRegexWhitespace(query: string): string {
  if (!SIGNIFICANT_REGEX_WHITESPACE.test(query) || !query.trim()) return query;
  if (/\(\?[A-Za-z]*x|\\[ \t]/.test(query)) return query;
  // A literal \{ starts no quantifier. Pair off escaped backslashes before checking the brace.
  if (/(?<!\\)\{[^{}]*[ \t]/.test(query.replaceAll("\\\\", "_"))) return query;

  let result = "";
  let index = 0;
  let runStart = -1;
  let hasFilterEscape = false;

  const flushRun = (end: number) => {
    const raw = query.slice(runStart, end);
    if (hasFilterEscape || !SIGNIFICANT_REGEX_WHITESPACE.test(raw)) {
      result += raw;
    } else {
      const encoded = raw.replaceAll(" ", "\\x20").replaceAll("\t", "\\x09");
      result += isGrepFilterWord(encoded) ? `\\x00{0}${encoded}` : encoded;
    }
    runStart = -1;
    hasFilterEscape = false;
  };

  for (const match of query.matchAll(/\S+/g)) {
    const word = match[0];
    const wordStart = match.index;
    const wordEnd = wordStart + word.length;
    if (isGrepFilterWord(word)) {
      if (runStart >= 0) {
        // Keep one whitespace char adjacent to a filter as fff's token separator.
        const separatorStart = wordStart - 1;
        flushRun(separatorStart);
        result += query.slice(separatorStart, wordEnd);
      } else {
        result += query.slice(index, wordEnd);
      }
      index = wordEnd;
      continue;
    }
    if (runStart < 0) {
      const separatorEnd = index > 0 ? index + 1 : 0;
      result += query.slice(index, separatorEnd);
      runStart = separatorEnd;
    }
    if (/^\\[*!/]/.test(word)) hasFilterEscape = true;
    index = wordEnd;
  }

  if (runStart >= 0) {
    flushRun(query.length);
  } else {
    result += query.slice(index);
  }
  return result;
}

// fff greps a lone `src/` or `/src` folder word as text.
function isLonePathSearchWord(word: string, wordCount: number): boolean {
  return wordCount === 1 && /^\/.*[^/]|^[^*!].*\/$/s.test(word);
}

function foldCaseForFffLiteralQuery(query: string): string {
  const matches = [...query.matchAll(/\P{White_Space}+/gu)];
  const wordCount = matches.length;
  let result = "";
  let index = 0;
  let runStart = -1;

  const flushRun = (end: number) => {
    const raw = query.slice(runStart, end);
    const encoded = foldCaseForLiteralSearch(raw).replace(/\p{White_Space}/gu, (character) => {
      const codePoint = character.codePointAt(0)!;
      return codePoint <= 0x7f
        ? `\\x${codePoint.toString(16).padStart(2, "0")}`
        : `\\u{${codePoint.toString(16)}}`;
    });
    result +=
      isGrepFilterWord(encoded) || /^(?:\\[*!/]|[!*])/.test(encoded)
        ? `\\x00{0}${encoded}`
        : encoded;
    runStart = -1;
  };

  for (const match of matches) {
    const word = match[0];
    const wordStart = match.index;
    const wordEnd = wordStart + word.length;
    if (isPlainGrepFilterWord(word, wordCount)) {
      // Lowercased as in plain mode: fff matches path globs and non-ASCII exclusions by case.
      if (runStart >= 0) {
        const separatorStart = wordStart - 1;
        flushRun(separatorStart);
        result += query.slice(separatorStart, wordEnd).toLowerCase();
      } else {
        result += query.slice(index, wordEnd).toLowerCase();
      }
      index = wordEnd;
      continue;
    }
    if (runStart < 0) {
      const separatorEnd = index > 0 ? index + 1 : 0;
      result += query.slice(index, separatorEnd);
      runStart = separatorEnd;
    }
    index = wordEnd;
  }

  if (runStart >= 0) {
    flushRun(query.length);
  } else {
    result += query.slice(index);
  }
  return result;
}

function buildContentSearchQuery(input: Omit<ProjectSearchContentsInput, "cwd">): {
  readonly searchQuery: string;
  readonly regexMode: boolean;
} {
  if (input.useRegex) {
    const query = preserveRegexWhitespace(input.query);
    return {
      searchQuery: insertRegexFlags(query, input.caseSensitive ? "(?R)" : "(?Ri)"),
      regexMode: true,
    };
  }
  if (!input.caseSensitive && foldsCase(input.query)) {
    return { searchQuery: foldCaseForFffLiteralQuery(input.query), regexMode: true };
  }
  const lone = input.query.trim();
  // fff would filter files by a lone `!user` or `src/*` as well. Behind an escape it is only text.
  if (!/\s/.test(lone) && isGrepFilterWord(lone)) {
    // In regex mode fff turns every `\n` into a line break, even behind an escaped backslash.
    const text = input.caseSensitive
      ? escapeRegExp(lone).replaceAll("\\n", "\\[n]")
      : foldCaseForLiteralSearch(lone);
    return { searchQuery: `\\x00{0}${text}`, regexMode: true };
  }
  return {
    searchQuery: input.caseSensitive ? input.query : input.query.toLowerCase(),
    regexMode: false,
  };
}

const BARE_WORD = /^[\p{Letter}\p{Mark}\p{Number}_]+$/u;
const REGEX_ASSERTIONS_ONLY = /^(?:[$^]|\\[AbBz])*$/;
const REGEX_WORD_BRANCH = /^(?:[\p{Letter}\p{Mark}\p{Number}_]\+?)+$/u;

function simplifyWholeWordRegex(query: string): string | undefined {
  const branches = query.split("|").filter((branch) => !REGEX_ASSERTIONS_ONLY.test(branch));
  if (branches.length > 1 && branches.every((branch) => BARE_WORD.test(branch))) {
    // fff picks the first alternative before the whole-word filter can reject a prefix.
    return branches.sort((left, right) => right.length - left.length).join("|");
  }
  return branches.every((branch) => REGEX_WORD_BRANCH.test(branch))
    ? branches.join("|")
    : undefined;
}

// fff's regexes search bytes and have no lookaround, so the edges of a non-ASCII word are spelled
// out: the line's edge, a character that is not a word character, or bytes that are not UTF-8.
// Those decode to U+FFFD, which the JS word check takes for a boundary. No class may match the
// newline: fff's searcher takes it that a match stays within its line.
const CONTINUATION = String.raw`[\x80-\xBF]`;
const NON_WORD = String.raw`(?u:[^\p{L}\p{M}\p{N}_\x0a])`;
const BAD_SECOND_OF_3 = String.raw`(?:\xE0[\x80-\x9F]|\xED[\xA0-\xBF])`;
const BAD_SECOND_OF_4 = String.raw`(?:\xF0[\x80-\x8F]|\xF4[\x90-\xBF])`;
// Bytes before the word that do not end a character: a lead byte, or continuation bytes that are
// too few or too many for the byte in front of them.
const ILL_FORMED_BEFORE = [
  String.raw`[\xC0-\xFF]`,
  String.raw`(?:^|[^\x80-\xBF\xC2-\xF4\x0a])${CONTINUATION}{1,3}`,
  String.raw`[\xC2-\xDF]${CONTINUATION}{2,3}`,
  String.raw`[\xE0-\xEF](?:${CONTINUATION}|${CONTINUATION}{3})`,
  String.raw`[\xF0-\xF4]${CONTINUATION}{1,2}`,
  String.raw`${CONTINUATION}{4}`,
  String.raw`${BAD_SECOND_OF_3}${CONTINUATION}`,
  String.raw`${BAD_SECOND_OF_4}${CONTINUATION}{2}`,
].join("|");
// Bytes after the word that do not start a character: a byte that leads nothing, or a lead byte
// without its continuation bytes.
const NO_CONTINUATION = String.raw`(?:$|[^\x80-\xBF\x0a])`;
const ILL_FORMED_AFTER = [
  String.raw`[\x80-\xC1\xF5-\xFF]`,
  String.raw`[\xC2-\xF4]${NO_CONTINUATION}`,
  String.raw`[\xE0-\xF4]${CONTINUATION}${NO_CONTINUATION}`,
  String.raw`[\xF0-\xF4]${CONTINUATION}{2}${NO_CONTINUATION}`,
  BAD_SECOND_OF_3,
  BAD_SECOND_OF_4,
].join("|");
const WORD_START = `(?:^|${NON_WORD}|${ILL_FORMED_BEFORE})`;
const WORD_END = `(?:$|${NON_WORD}|${ILL_FORMED_AFTER})`;

interface WholeWordPrefilter {
  // The regex fff searches with, which leaves out lines that hold the word only inside longer ones.
  readonly pattern: string;
  // Finds the word in a returned line; fff's own ranges for `pattern` take in the edges.
  readonly word: RegExp;
  // The JS check's boundaries, for truncated lines and files.
  readonly exact: string;
  // Queries with a space keep overlapping hits, as plain search does: `a a` is in `a a a` twice.
  readonly overlapping: boolean;
}

function buildWholeWordPrefilter(
  input: Omit<ProjectSearchContentsInput, "cwd">,
  { text, filters }: NonNullable<ReturnType<typeof splitWholeWordQuery>>,
): WholeWordPrefilter {
  // fff splits a regex at spaces and could read the pieces, or a pattern holding a/b, as filters.
  // Filters go first: fff takes far longer over a regex with a filter after it.
  const asQuery = (pattern: string) =>
    [...filters, `\\x00{0}${pattern.replaceAll(" ", "\\x20")}`].join(" ");
  const hasSpace = input.query.includes(" ");
  if (/^\p{ASCII}+$/u.test(text)) {
    const escaped = escapeRegExp(text);
    const flags = `${input.caseSensitive ? "" : "i"}-u`;
    const exact = asQuery(`${WORD_START}(?${flags}:${escaped})${WORD_END}`);
    return {
      // `-u` keeps `\b` and `i` to ASCII: plain search does not fold `ſ` or `K`, and any non-ASCII
      // neighbour stays a candidate. A query with a space searches for the exact edges right
      // away, which takes slightly longer but never needs a second scan.
      pattern: hasSpace ? exact : asQuery(`(?${flags})\\b${escaped}\\b`),
      // No `u` flag: with it, `i` would fold `ſ` and `K` onto ASCII letters.
      word: new RegExp(escaped, input.caseSensitive ? "g" : "gi"),
      exact,
      overlapping: hasSpace,
    };
  }
  const { searchQuery, regexMode } = buildContentSearchQuery({ ...input, query: text });
  const literal = regexMode ? searchQuery : escapeRegExp(searchQuery);
  // As plain search does: fff folds ASCII letters only, and not at all while an uppercase
  // character is left in the lowercased query.
  const word =
    input.caseSensitive || regexMode || /\p{Uppercase}/u.test(searchQuery)
      ? literal
      : literal.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
  const pattern = asQuery(`${WORD_START}${word}${WORD_END}`);
  return {
    pattern,
    word: new RegExp(word, "gu"),
    exact: pattern,
    overlapping: hasSpace && !regexMode,
  };
}

// Patterns that only match word characters need the exact outer boundaries. Other patterns can
// match punctuation at either edge, so include the native boundary assertion for those matches.
function buildWholeWordRegex(searchQuery: string, wordOnly: boolean): string {
  if (wordOnly) return `${WORD_START}(?:${searchQuery})${WORD_END}`;
  return `(?:(?u:\\b)|${WORD_START})(?:${searchQuery})(?:(?u:\\b)|${WORD_END})`;
}

// Edges for the search itself, so lines that hold the regex only inside longer words do not use up
// a file's 100 matches. They are zero-width, so the ranges fff reports stay the regex's own, and
// they fail only between two ASCII word characters: every edge the JS word check takes passes, and
// that check still decides on a neighbour that is not ASCII.
const REGEX_WORD_START = String.raw`(?-u:\b{start-half}|\b)`;
const REGEX_WORD_END = String.raw`(?-u:\b{end-half}|\b)`;

// fff takes filter words (`*.ts`, `!dist`, `src/`, `{a,b}.ts`, `type:rust`) out of a query word by
// word before it compiles the rest. Wrapping changes the first and last word, so a query is wrapped
// only when both are search text either way. A word that starts with a backslash is never a filter
// to fff, hence the leading `\x00{0}`, which matches nothing.
function buildWholeWordRegexPrefilter(searchQuery: string): string | undefined {
  // Rust and JS disagree on whether U+0085 and U+FEFF are whitespace. With the `x` flag, a `#`
  // comment would take in the closing edge.
  if (/[\u0085\uFEFF]|\(\?[A-Za-z-]*x/.test(searchQuery)) return undefined;
  const words = searchQuery.trim().split(/\s+/);
  const isFilterWord = (word: string) => {
    const braces = /\{(.*)\}/s.exec(word)?.[1] ?? "";
    return /^[*!]|\/|^type:/.test(word) || (braces.includes(",") && /[A-Za-z]/.test(braces));
  };
  const last = words.at(-1)!;
  if (isFilterWord(words[0]!) || isFilterWord(last)) return undefined;
  // The wrapped last word ends in the edge's braces, which would make a glob of `{2,`.
  if (words.length > 1 && /\{.*,/s.test(last)) return undefined;
  return String.raw`\x00{0}${REGEX_WORD_START}(?:${words.join(" ")})${REGEX_WORD_END}`;
}

// fff cuts `lineContent` at this many bytes, at a character boundary, and reports no ranges past it.
const FFF_LINE_PREVIEW_BYTES = 512;

function mayHaveMoreLineContent(line: string): boolean {
  return Buffer.byteLength(line) > FFF_LINE_PREVIEW_BYTES - 4;
}

// The JS word check decides, on every hit in the line.
// With `wholeWord`, a rejected hit is retried one character on, so `a-a` still finds the
// overlapping whole word in `xa-a-a`.
function findWordRanges(
  line: string,
  word: RegExp,
  wholeWord: boolean,
  previewLength = line.length,
  overlapping = false,
): Array<{ readonly start: number; readonly end: number }> {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  word.lastIndex = 0;
  for (let match = word.exec(line); match !== null; match = word.exec(line)) {
    const range = { start: match.index, end: match.index + match[0].length };
    const accepted = !wholeWord || isWholeWordRange(line, range);
    if (accepted) ranges.push(range);
    if (!accepted || overlapping) {
      word.lastIndex = range.start + (codePointAt(line, range.start)?.length ?? 1);
    }
    // Past the preview we only need the first valid hit to keep the line.
    if (word.lastIndex >= previewLength && ranges.length > 0) break;
  }
  return ranges;
}

function mapContentMatchRanges(
  line: string,
  byteRanges: ReadonlyArray<readonly [number, number]>,
  rawLine?: Buffer,
): Array<{ readonly start: number; readonly end: number }> {
  if (!rawLine && !/[^\x00-\x7f]/.test(line)) {
    const clamp = (offset: number) => Math.max(0, Math.min(line.length, offset));
    return byteRanges.map(([start, end]) => ({ start: clamp(start), end: clamp(end) }));
  }
  const lineBytes = rawLine ?? Buffer.from(line);
  let decodedBytes = 0;
  let decodedLength = 0;
  const toStringIndex = (byteOffset: number) => {
    const end = Math.max(0, Math.min(lineBytes.length, byteOffset));
    // Reuse the previous prefix only at a UTF-8 boundary. A partial character decodes as U+FFFD.
    if (end < decodedBytes || (end < lineBytes.length && (lineBytes[end]! & 0xc0) === 0x80)) {
      return Math.min(line.length, lineBytes.toString("utf8", 0, end).length);
    }
    decodedLength += lineBytes.toString("utf8", decodedBytes, end).length;
    decodedBytes = end;
    return Math.min(line.length, decodedLength);
  };
  return byteRanges.map(([startByte, endByte]) => ({
    start: toStringIndex(startByte),
    end: toStringIndex(endByte),
  }));
}

// fff reports raw file byte offsets in matchRanges, while invalid UTF-8 expands to 3-byte U+FFFD in lineContent.
const readRawLinesForMatches = Effect.fn("WorkspaceSearchIndex.readRawLinesForMatches")(function* (
  cwd: string,
  path: Path.Path,
  items: ReadonlyArray<GrepMatch>,
  byteLimit = FFF_LINE_PREVIEW_BYTES,
) {
  return yield* Effect.promise(async (signal) => {
    const rawLines = new Map<GrepMatch, Buffer>();
    const buffer = Buffer.allocUnsafe(byteLimit);
    for (const [relativePath, fileMatches] of Map.groupBy(items, (match) => match.relativePath)) {
      if (signal.aborted) break;
      try {
        const handle = await NodeFSP.open(path.join(cwd, relativePath), "r");
        try {
          for (const match of fileMatches) {
            let read = 0;
            while (read < buffer.length && !signal.aborted) {
              const { bytesRead } = await handle.read(
                buffer,
                read,
                buffer.length - read,
                match.byteOffset + read,
              );
              if (bytesRead === 0) break;
              read += bytesRead;
            }
            if (signal.aborted) break;
            const slice = buffer.subarray(0, read);
            const lf = slice.indexOf(0x0a);
            const atLineEnd = lf !== -1 || read < buffer.length;
            let raw = lf === -1 ? slice : slice.subarray(0, lf);
            if (atLineEnd) while (raw.at(-1) === 0x0d) raw = raw.subarray(0, -1);
            const decoded = raw.toString("utf8");
            const mayBeTruncated = !atLineEnd || byteLimit > FFF_LINE_PREVIEW_BYTES;
            if (
              (mayBeTruncated
                ? decoded.startsWith(match.lineContent)
                : decoded === match.lineContent) &&
              match.matchRanges.every(([, end]) => end <= raw.length)
            ) {
              rawLines.set(match, Buffer.from(raw));
            }
          }
        } finally {
          await handle.close();
        }
      } catch {
        // Missing or unreadable files fall back to Buffer.from(match.lineContent).
      }
    }
    return rawLines;
  });
});

// Git before 2.55 reports wrong `--column` values for every match after a line's first, so
// later matches are found by their text, searching on from the end of the previous one.
function locateRegexMatches(
  line: string,
  matches: { readonly column: number; readonly texts: ReadonlyArray<string> } | undefined,
): Array<{ readonly start: number; readonly end: number }> {
  if (!matches) return [];
  const lineBytes = Buffer.from(line);
  const toStringIndex = (byteOffset: number) => lineBytes.subarray(0, byteOffset).toString().length;
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  // The column counts the file's bytes; invalid UTF-8 decodes to U+FFFD, never fewer bytes, so the
  // column can only land early and the first match is found by its text from there too.
  const firstStart = toStringIndex(matches.column - 1);
  for (const text of matches.texts) {
    const start = line.indexOf(text, ranges.length > 0 ? ranges.at(-1)!.end : firstStart);
    if (start >= 0) {
      ranges.push({ start, end: start + text.length });
    } else if (ranges.length === 0) {
      // Git outside a UTF-8 locale can match part of a character, whose bytes decode to U+FFFD.
      const endByte = matches.column - 1 + Buffer.byteLength(text);
      ranges.push({ start: firstStart, end: toStringIndex(endByte) });
    } else {
      break;
    }
  }
  return ranges;
}

// `git grep -z` records: NUL-terminated metadata fields (filenames may contain LF), then LF-terminated text.
function parseGitGrepRecords(
  stdout: string,
  fieldCount: number,
  truncated: boolean,
): Array<Array<string>> {
  const records: Array<Array<string>> = [];
  let offset = 0;
  while (offset < stdout.length) {
    const fields: Array<string> = [];
    let complete = true;
    for (let index = 0; index < fieldCount - 1; index += 1) {
      const delimiter = stdout.indexOf("\0", offset);
      if (delimiter === -1) {
        complete = false;
        break;
      }
      fields.push(stdout.slice(offset, delimiter));
      offset = delimiter + 1;
    }
    if (!complete) break;
    const lineEnd = stdout.indexOf("\n", offset);
    if (lineEnd === -1) {
      if (truncated) break;
      fields.push(stdout.slice(offset));
      records.push(fields);
      break;
    }
    fields.push(stdout.slice(offset, lineEnd));
    records.push(fields);
    offset = lineEnd + 1;
  }
  return records;
}

// Post-filter whole words: consuming boundary regexes swallow adjacent separators and widen ranges; \b misses punctuation edges.
function isWholeWordRange(
  line: string,
  range: { readonly start: number; readonly end: number },
): boolean {
  if (range.end <= range.start) return false;
  const isWord = (character: string | undefined) =>
    character !== undefined && WORD_CHARACTER.test(character);
  const leftIsBoundary =
    range.start === 0 ||
    !isWord(codePointBefore(line, range.start)) ||
    !isWord(codePointAt(line, range.start));
  const rightIsBoundary =
    range.end >= line.length ||
    !isWord(codePointAt(line, range.end)) ||
    !isWord(codePointBefore(line, range.end));
  return leftIsBoundary && rightIsBoundary;
}

function withDirectoryAncestors(entries: ReadonlyArray<ProjectEntry>): ProjectEntry[] {
  const entryByPath = new Map(entries.map((entry) => [entry.path, entry]));
  for (const entry of entries) {
    let parentPath = parentPathOf(entry.path);
    while (parentPath) {
      if (!entryByPath.has(parentPath)) {
        entryByPath.set(parentPath, { path: parentPath, kind: "directory" });
      }
      parentPath = parentPathOf(parentPath);
    }
  }
  return [...entryByPath.values()];
}

interface ScannedDirectory {
  readonly directory: string;
  readonly links: ReadonlyArray<ProjectEntry>;
  /** Every symlink in the folder, including ones dropped for leaving the workspace. */
  readonly linkPaths: ReadonlyArray<string>;
  /** A nested repository (or the workspace's own), whose ignore rules own what is below it. */
  readonly isRepository: boolean;
  readonly ignoreFile: string | undefined;
}

const joinEntryPath = (directory: string, name: string) =>
  directory ? `${directory}/${name}` : name;

/**
 * fff skips symlinks, and `followSymlinks` drops file links, dedupes folder links, and walks out
 * of the workspace. So links are read from the folders fff already indexed (ignore rules applied),
 * without descending into them, and kept only when they resolve inside the workspace.
 *
 * Untraced: it runs once per indexed folder, under `WorkspaceSearchIndex.scanSymlinkEntries`' span.
 */
const scanDirectory = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  root: string,
  directory: string,
) {
  // Effect's readDirectory returns bare names; one lstat per child would cost far more.
  const children = yield* Effect.promise(() =>
    NodeFSP.readdir(path.join(cwd, directory), { withFileTypes: true }).catch(() => []),
  );
  const links: ProjectEntry[] = [];
  const linkPaths: string[] = [];
  let isRepository = false;
  let ignoreFile: string | undefined;
  for (const child of children) {
    if (child.name === ".git") isRepository = true;
    if (child.name === ".ignore" && child.isFile()) {
      ignoreFile = yield* fileSystem
        .readFileString(path.join(cwd, directory, child.name))
        .pipe(Effect.orElseSucceed(() => undefined));
    }
    if (!child.isSymbolicLink()) continue;
    const entryPath = joinEntryPath(directory, child.name);
    linkPaths.push(entryPath);
    const absolutePath = path.join(cwd, entryPath);
    const target = yield* Effect.all([
      fileSystem.realPath(absolutePath),
      fileSystem.stat(absolutePath),
    ]).pipe(Effect.orElseSucceed(() => undefined));
    if (!target) continue;
    const relative = path.relative(root, target[0]);
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      relative.split(path.sep).includes(".git") ||
      (target[1].type !== "Directory" && target[1].type !== "File")
    ) {
      continue;
    }
    links.push({ path: entryPath, kind: target[1].type === "Directory" ? "directory" : "file" });
  }
  return { directory, links, linkPaths, isRepository, ignoreFile } satisfies ScannedDirectory;
});

/** Whether `entryPath` is `directory` itself or below it. */
const isWithin = (entryPath: string, directory: string) =>
  directory === "" || entryPath.startsWith(`${directory}/`);

/**
 * fff reads `.ignore` files alongside git's rules, and like ripgrep the nearest one that matches
 * decides, ahead of any `.gitignore`. `ignoreFiles` is ordered deepest folder first.
 */
function decideByIgnoreFiles(
  entry: ProjectEntry,
  ignoreFiles: ReadonlyArray<{ readonly directory: string; readonly file: IgnoreFile }>,
): IgnoreDecision | undefined {
  for (const { directory, file } of ignoreFiles) {
    if (!isWithin(entry.path, directory) || entry.path === directory) continue;
    const relative = directory ? entry.path.slice(directory.length + 1) : entry.path;
    // Like git and ripgrep, a link is never a folder to a folder-only rule, whatever it targets.
    const decision = file.decide(relative, false);
    if (decision) return decision;
  }
  return undefined;
}

const GLOB_WORD = /[*?]|\{[^}]*,/;
const EXTENSION_GLOB = /^\*\.([^*?{}/]+)$/;

// fff matches plain words smart-case but globs case-sensitively, so only plain words fold.
function lowercasePlainWords(query: string): string {
  return query.replace(/\S+/g, (word) => (GLOB_WORD.test(word) ? word : word.toLowerCase()));
}

/**
 * Reads filter words out of a query the way fff does: bare `*.ext` words are case-insensitive
 * extensions ORed together, other globs must each match the whole path, and a leading `!`
 * excludes paths matching the rest of the word.
 */
function parseGlobQuery(query: string) {
  const extensions: string[] = [];
  const filters: Array<(path: string) => boolean> = [];
  const fuzzy: string[] = [];
  for (const word of query.split(/\s+/).filter(Boolean)) {
    // fff reads `!` plus fewer than three characters as ordinary text, not an exclusion.
    if (word.startsWith("!") && word.length > 3) {
      const excluded = exclusionMatcher(word.slice(1));
      filters.push((path) => !excluded(path));
      continue;
    }
    const extension = EXTENSION_GLOB.exec(word)?.[1];
    if (extension) extensions.push(`.${extension.toLowerCase()}`);
    else if (GLOB_WORD.test(word)) filters.push(globMatcher(word));
    else fuzzy.push(word);
  }
  return {
    fuzzy,
    matches: (path: string) =>
      (extensions.length === 0 ||
        extensions.some((extension) => path.toLowerCase().endsWith(extension))) &&
      filters.every((filter) => filter(path)),
  };
}

function exclusionMatcher(word: string): (path: string) => boolean {
  const extension = EXTENSION_GLOB.exec(word)?.[1]?.toLowerCase();
  if (extension) return (path) => path.toLowerCase().endsWith(`.${extension}`);
  if (GLOB_WORD.test(word)) return globMatcher(word);
  const needle = word.toLowerCase();
  // fff reads a word with a leading or trailing slash as whole folder names.
  if (needle.startsWith("/") || needle.endsWith("/")) {
    const folders = `/${needle.replace(/^\/+|\/+$/g, "")}/`;
    return (path) => `/${path.toLowerCase()}`.includes(folders);
  }
  return (path) => path.toLowerCase().includes(needle);
}

type GlobToken =
  | { readonly kind: "char"; readonly char: string }
  | { readonly kind: "any" }
  | { readonly kind: "star" }
  | { readonly kind: "alternatives"; readonly options: ReadonlyArray<ReadonlyArray<GlobToken>> };

// fff's `*` and `?` cross folders, and `?` consumes one UTF-8 byte. Matching tracks every
// reachable path offset at once, so a typed glob costs its length times the path length,
// however many wildcards or braces it has.
function globMatcher(glob: string): (path: string) => boolean {
  if (glob.includes("?")) {
    const match = compileGlobMatcher(globBytes(glob));
    return (path) => match(globBytes(path));
  }
  return compileGlobMatcher(glob);
}

function compileGlobMatcher(glob: string): (path: string) => boolean {
  const tokens = parseGlob(glob, 0, glob.length, 0);
  return (path) => {
    const start = new Uint8Array(path.length + 1);
    start[0] = 1;
    return matchGlobTokens(tokens, path, start)[path.length] === 1;
  };
}

// Deeper braces read as literal text, which bounds parse and match recursion on hostile queries.
const GLOB_BRACE_DEPTH_MAX = 8;

function parseGlob(glob: string, start: number, end: number, braceDepth: number): GlobToken[] {
  const tokens: GlobToken[] = [];
  let index = start;
  while (index < end) {
    const char = glob[index]!;
    // `**/` is zero or more folders.
    if (glob.startsWith("**/", index) && (index === start || glob[index - 1] === "/")) {
      tokens.push({
        kind: "alternatives",
        options: [[], [{ kind: "star" }, { kind: "char", char: "/" }]],
      });
      index += 3;
    } else if (char === "*") {
      tokens.push({ kind: "star" });
      index += 1;
    } else if (char === "?") {
      tokens.push({ kind: "any" });
      index += 1;
    } else if (char === "{") {
      const close = braceDepth < GLOB_BRACE_DEPTH_MAX ? closingBrace(glob, index, end) : undefined;
      if (close === undefined) {
        tokens.push({ kind: "char", char });
        index += 1;
        continue;
      }
      const options: GlobToken[][] = [];
      let optionStart = index + 1;
      let depth = 0;
      for (let cursor = index + 1; cursor < close; cursor += 1) {
        if (glob[cursor] === "{") depth += 1;
        else if (glob[cursor] === "}") depth -= 1;
        else if (glob[cursor] === "," && depth === 0) {
          options.push(parseGlob(glob, optionStart, cursor, braceDepth + 1));
          optionStart = cursor + 1;
        }
      }
      options.push(parseGlob(glob, optionStart, close, braceDepth + 1));
      tokens.push({ kind: "alternatives", options });
      index = close + 1;
    } else {
      tokens.push({ kind: "char", char });
      index += 1;
    }
  }
  return tokens;
}

function closingBrace(glob: string, open: number, end: number): number | undefined {
  let depth = 0;
  for (let index = open + 1; index < end; index += 1) {
    if (glob[index] === "{") depth += 1;
    else if (glob[index] === "}") {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return undefined;
}

// `reach[offset]` is 1 when the tokens so far can end at that path offset.
function matchGlobTokens(
  tokens: ReadonlyArray<GlobToken>,
  path: string,
  start: Uint8Array,
): Uint8Array {
  let reach = start;
  for (const token of tokens) {
    const next = new Uint8Array(path.length + 1);
    let reachable = false;
    if (token.kind === "alternatives") {
      for (const option of token.options) {
        const optionReach = matchGlobTokens(option, path, reach);
        for (let offset = 0; offset < optionReach.length; offset += 1) {
          if (optionReach[offset] === 1) next[offset] = 1;
        }
      }
      reachable = next.includes(1);
    } else if (token.kind === "star") {
      for (let offset = 0; offset <= path.length; offset += 1) {
        reachable ||= reach[offset] === 1;
        if (reachable) next[offset] = 1;
      }
    } else {
      for (let offset = 0; offset < path.length; offset += 1) {
        if (reach[offset] === 1 && (token.kind === "any" || path[offset] === token.char)) {
          next[offset + 1] = 1;
          reachable = true;
        }
      }
    }
    if (!reachable) return next;
    reach = next;
  }
  return reach;
}

/** Places each symlink before the first index result that matches the query less closely. */
function mergeSymlinkMatches(
  indexed: ProjectSearchEntriesResult,
  linkPaths: ReadonlySet<string>,
  symlinks: ReadonlyArray<ProjectEntry>,
  query: string,
  limit: number,
): ProjectSearchEntriesResult {
  if (linkPaths.size === 0) return indexed;
  // fff's watcher indexes links created after its scan, under a kind of its own choosing, so a
  // path it already returned takes the link's kind (or drops out of a kind-filtered search).
  const symlinkByPath = new Map(symlinks.map((entry) => [entry.path, entry]));
  const createScore = (scoredQuery: string) => {
    const { fuzzy, matches } = parseGlobQuery(scoredQuery);
    return (entry: ProjectEntry) => {
      if (!matches(entry.path)) return Number.POSITIVE_INFINITY;
      const lowerPath = entry.path.toLowerCase();
      let total = 0;
      for (const word of fuzzy) {
        const wordScore = scoreSubsequenceMatch(lowerPath, word);
        if (wordScore === null) return Number.POSITIVE_INFINITY;
        total += wordScore;
      }
      return total;
    };
  };
  const rankMatches = (candidates: ReadonlyArray<ProjectEntry>) =>
    candidates
      .flatMap((entry) => {
        const entryScore = score(entry);
        return Number.isFinite(entryScore) ? [{ entry, score: entryScore }] : [];
      })
      .toSorted((left, right) => left.score - right.score);
  let score = createScore(query);
  let matched = rankMatches(symlinks);
  // Outside globs, fff ignores a `:line:column` ending the query. A filename can also hold a
  // colon, so file links drop the position only when no entry matches the query as typed.
  const { path: unpositionedQuery } = splitFilePathPosition(query);
  if (
    matched.length === 0 &&
    unpositionedQuery &&
    unpositionedQuery !== query &&
    !GLOB_WORD.test(query) &&
    !indexed.entries.some((entry) => Number.isFinite(score(entry)))
  ) {
    score = createScore(unpositionedQuery);
    matched = rankMatches(symlinks.filter((entry) => entry.kind === "file"));
  }
  const indexedPaths = new Set(indexed.entries.map((entry) => entry.path));
  const pending = matched.filter(({ entry }) => !indexedPaths.has(entry.path));
  const entries: ProjectEntry[] = [];
  let nextPending = 0;
  for (const indexedEntry of indexed.entries) {
    const entry = linkPaths.has(indexedEntry.path)
      ? symlinkByPath.get(indexedEntry.path)
      : indexedEntry;
    if (!entry) continue;
    const entryScore = score(entry);
    while (nextPending < pending.length && pending[nextPending]!.score < entryScore) {
      entries.push(pending[nextPending++]!.entry);
    }
    entries.push(entry);
  }
  for (; nextPending < pending.length; nextPending += 1) entries.push(pending[nextPending]!.entry);
  return {
    entries: entries.slice(0, limit),
    truncated: indexed.truncated || entries.length > limit,
  };
}

// Git also ignores paths from .git/info/exclude and the global excludes file.
const listGitIgnoredPaths = Effect.fn("WorkspaceSearchIndex.listGitIgnoredPaths")(function* (
  probes: WorkspaceSearchProbe["Service"],
  hostIsWindows: boolean,
) {
  const result = yield* probes.run({ kind: "ignoredPaths" });
  if (result.exitCode !== 0 || result.stdoutTruncated) return [];
  // Keep the trailing slash so directory-only rules can match.
  return result.stdout
    .split("\0")
    .filter(Boolean)
    .map((entry) => toPosixPath(entry, hostIsWindows));
});

function mixedItemPath(item: MixedItem): string {
  return item.item.relativePath;
}

function isIgnoredPath(
  ignoredPaths: ReadonlySet<string>,
  relativePath: string,
  hostIsWindows: boolean,
): boolean {
  const posixPath = trimDirectorySeparator(toPosixPath(relativePath, hostIsWindows));
  // fff skips `.git` folders but indexes the `.git` file of a linked worktree or submodule.
  if (posixPath.split("/").includes(".git")) return true;
  if (ignoredPaths.size === 0) return false;
  let candidate: string | undefined = posixPath;
  while (candidate) {
    if (ignoredPaths.has(candidate)) return true;
    candidate = parentPathOf(candidate);
  }
  return false;
}

const createFinder = Effect.fn("WorkspaceSearchIndex.createFinder")(function* (
  cwd: string,
  variant: WorkspaceSearchIndexVariant,
  qualification?: { readonly logFilePath: string },
) {
  const result = yield* Effect.try({
    try: () =>
      FileFinder.create({
        basePath: cwd,
        ...(qualification ? { logFilePath: qualification.logFilePath } : {}),
        disableMmapCache: true,
        // Content indexing costs CPU/memory; path-only consumers use the lightweight index.
        disableContentIndexing: variant !== "content",
        disableWatch: false,
        cacheBudgetMaxFiles: 1024,
        cacheBudgetMaxBytes: 32 * 1024 * 1024,
        // fff also applies its cache item limit to uncached grep reads. Keep its
        // default searchable file size; the byte/count limits still bound retained cache.
        aiMode: false,
        enableFsRootScanning: true,
        enableHomeDirScanning: true,
      }),
    catch: (cause) =>
      new WorkspaceSearchIndexCreateFailed({
        cwd,
        reason: "FileFinder.create threw unexpectedly.",
        cause,
      }),
  });
  if (result.ok) return result.value;
  return yield* new WorkspaceSearchIndexCreateFailed({
    cwd,
    reason: result.error,
  });
});

/**
 * One native finder and what still uses it. A retired finder is destroyed only once every native
 * call (and every operation pinned to it) has settled, so a replacement never pulls it out from
 * under a pending call.
 */
interface FinderGeneration {
  readonly finder: FileFinderType;
  holds: number;
  retired: boolean;
  destroyed: boolean;
  /** Runs when a hold ends, to destroy a retired finder nobody uses any more. */
  readonly onHoldEnded: () => void;
}

/** Runs a native call while holding its finder; the hold ends when the call settles, even if the caller was interrupted. */
async function callNative<A>(
  generation: FinderGeneration,
  call: (finder: FileFinderType) => Promise<A>,
): Promise<A> {
  generation.holds += 1;
  try {
    return await call(generation.finder);
  } finally {
    generation.holds -= 1;
    generation.onHoldEnded();
  }
}

const waitForIndexReady = Effect.fn("WorkspaceSearchIndex.waitForIndexReady")(function* <E>(
  cwd: string,
  generation: FinderGeneration,
  onFailure: (input: { readonly reason: string; readonly cause?: unknown }) => E,
): Effect.fn.Return<void, E | WorkspaceSearchIndexScanTimedOut> {
  const result = yield* Effect.tryPromise({
    try: () =>
      callNative(generation, (finder) => finder.waitForIndexReady(WORKSPACE_INDEX_SCAN_TIMEOUT_MS)),
    catch: (cause) =>
      onFailure({
        reason: "FileFinder.waitForIndexReady rejected unexpectedly.",
        cause,
      }),
  }).pipe(Effect.uninterruptible);
  if (!result.ok) {
    return yield* Effect.fail(onFailure({ reason: result.error }));
  }
  if (!result.value) {
    return yield* new WorkspaceSearchIndexScanTimedOut({
      cwd,
      timeout: WORKSPACE_INDEX_SCAN_TIMEOUT,
    });
  }
});

export const make = Effect.fn("WorkspaceSearchIndex.make")(function* (
  cwd: string,
  variant: WorkspaceSearchIndexVariant = "paths",
  qualification?: { readonly logFilePath: string },
) {
  const hostIsWindows = yield* HostProcess.isWindows;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const destroyGeneration = (generation: FinderGeneration) => {
    if (generation.destroyed) return undefined;
    generation.destroyed = true;
    try {
      generation.finder.destroy();
      return undefined;
    } catch (cause) {
      return new WorkspaceSearchIndexDestroyFailed({ cwd, cause });
    }
  };
  const makeGeneration = (finder: FileFinderType): FinderGeneration => {
    const generation: FinderGeneration = {
      finder,
      holds: 0,
      retired: false,
      destroyed: false,
      onHoldEnded: () => {
        if (!generation.retired || generation.holds > 0) return;
        const failure = destroyGeneration(generation);
        // The call that held it has already settled, so the failure has no caller left to take it.
        if (failure) runFork(Effect.die(failure));
      },
    };
    return generation;
  };
  /** Marks the finder as no longer needed; it is destroyed now, or when its last hold ends. */
  const retireGeneration = (generation: FinderGeneration) =>
    Effect.suspend(() => {
      generation.retired = true;
      const failure = generation.holds === 0 ? destroyGeneration(generation) : undefined;
      return failure ? Effect.die(failure) : Effect.void;
    });
  // At most one replacement that outlasted a refresh's wait and keeps warming. It is promoted
  // once known ready, and retired when a newer refresh supersedes it or the index closes.
  let pendingReplacement: FinderGeneration | undefined;
  const retirePending = Effect.suspend(() => {
    const generation = pendingReplacement;
    pendingReplacement = undefined;
    return generation ? retireGeneration(generation) : Effect.void;
  });
  // The finder that answers reads. A strict content refresh swaps in a fully warmed replacement
  // here, so reads keep the previous index until the new one can answer.
  let active: FinderGeneration;
  active = yield* Effect.acquireRelease(
    createFinder(cwd, variant, qualification).pipe(Effect.map(makeGeneration)),
    (initial) =>
      Effect.suspend(() =>
        retirePending.pipe(Effect.ensuring(retireGeneration(active ?? initial))),
      ),
  );
  /** Pins the active finder for an operation that carries state, such as a grep cursor, between native calls. */
  const withActiveFinder = <A, E, R>(
    use: (generation: FinderGeneration) => Effect.Effect<A, E, R>,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const generation = active;
        generation.holds += 1;
        return generation;
      }),
      use,
      (generation) =>
        Effect.sync(() => {
          generation.holds -= 1;
          generation.onHoldEnded();
        }),
    );
  let initialScanTimedOut = false;
  // The content index reads every file, which takes minutes where antivirus scans each open,
  // so content searches do not wait for it; git grep answers until it is ready.
  let contentIndexPending = variant === "content";
  const probes = yield* WorkspaceSearchProbe;
  const root = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));

  /** The nearest `.ignore` with a pattern matching the path itself decides. */
  const makeIgnoreFileDecider = () => {
    const ignoreFiles = new Map<string, IgnoreFile | undefined>();
    const readIgnoreFile = Effect.fn("WorkspaceSearchIndex.readIgnoreFile")(function* (
      directory: string,
    ) {
      if (ignoreFiles.has(directory)) return ignoreFiles.get(directory);
      const contents = yield* Effect.gen(function* () {
        const actual = yield* fileSystem.realPath(path.join(root, directory, ".ignore"));
        const relative = path.relative(root, actual);
        // Ignore rules come from workspace files, including when a rule file is a symlink.
        if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
          return undefined;
        const info = yield* fileSystem.stat(actual);
        if (info.type !== "File") return undefined;
        return yield* fileSystem.readFileString(actual);
      }).pipe(Effect.orElseSucceed(() => undefined));
      const file = contents === undefined ? undefined : parseIgnoreFile(contents);
      ignoreFiles.set(directory, file);
      return file;
    });
    return Effect.fn("WorkspaceSearchIndex.decideByIgnoreFile")(function* (
      relativePath: string,
      isFolder: boolean,
    ) {
      let directory = parentPathOf(relativePath) ?? "";
      while (true) {
        const file = yield* readIgnoreFile(directory);
        const relative = directory ? relativePath.slice(directory.length + 1) : relativePath;
        const decision = file?.decide(relative, isFolder);
        if (decision || directory === "") return decision;
        directory = parentPathOf(directory) ?? "";
      }
    });
  };

  const loadIgnoredPaths = Effect.fn("WorkspaceSearchIndex.loadIgnoredPaths")(function* () {
    const decide = makeIgnoreFileDecider();
    const ignored = new Set<string>();
    const reincluded: string[] = [];
    for (const entry of yield* listGitIgnoredPaths(probes, hostIsWindows)) {
      const relativePath = trimDirectorySeparator(entry);
      if ((yield* decide(relativePath, entry.endsWith("/"))) !== "included") {
        ignored.add(relativePath);
      } else {
        reincluded.push(relativePath);
      }
    }
    return { ignored, reincluded };
  });
  let { ignored: ignoredPaths, reincluded: reincludedPaths } = yield* loadIgnoredPaths().pipe(
    Effect.mapError(
      (cause) => new WorkspaceSearchIndexCreateFailed({ cwd, reason: cause.message, cause }),
    ),
  );
  if (variant === "paths") {
    yield* waitForIndexReady(
      cwd,
      active,
      ({ reason, cause }) =>
        new WorkspaceSearchIndexCreateFailed({
          cwd,
          reason,
          cause,
        }),
    ).pipe(
      Effect.catchTags({
        WorkspaceSearchIndexScanTimedOut: () =>
          Effect.sync(() => {
            initialScanTimedOut = true;
          }),
      }),
    );
  }

  // fff's isScanning takes the picker lock too, so progress is read off the JS thread.
  const isScanning = Effect.promise(async () => {
    try {
      const progress = await callNative(active, (finder) => finder.getScanProgressAsync());
      return !progress.ok || progress.value.isScanning;
    } catch {
      return true;
    }
  });
  const hasIncompleteInitialScan = () => (initialScanTimedOut ? isScanning : Effect.succeed(false));

  const isContentIndexReady = Effect.fn("WorkspaceSearchIndex.isContentIndexReady")(function* (
    generation: FinderGeneration,
  ) {
    if (!contentIndexPending) return true;
    const progress = yield* Effect.promise(() =>
      callNative(generation, (finder) => finder.getScanProgressAsync()).catch(() => undefined),
    );
    if (progress?.ok && !progress.value.isScanning && progress.value.isWarmupComplete) {
      contentIndexPending = false;
    }
    return !contentIndexPending;
  });

  const runGitGrep = Effect.fn("WorkspaceSearchIndex.runGitGrep")(function* (
    pattern: string,
    options: {
      readonly regexMode: boolean;
      readonly ignoreCase: boolean;
      readonly maxMatchesPerFile: number;
      readonly onlyMatching: boolean;
      readonly pageSize: number;
    },
  ) {
    const grep = (paths?: ReadonlyArray<string>) =>
      probes.run({
        kind: "grep",
        pattern,
        regexMode: options.regexMode,
        ignoreCase: options.ignoreCase,
        onlyMatching: options.onlyMatching,
        ...(paths === undefined ? {} : { reincludedPaths: paths }),
      });
    return yield* Effect.gen(function* () {
      const primary = yield* grep();
      if (primary.exitCode > 1 || primary.stdoutTruncated || reincludedPaths.length === 0)
        return primary;
      const paths: string[] = [];
      for (const path of reincludedPaths) {
        if (
          paths.length === 64 ||
          Buffer.byteLength(encodeReincludedPaths([...paths, path])) > PROBE_LIMITS.headerBytes
        )
          break;
        paths.push(path);
      }
      if (paths.length === 0) return { ...primary, stdoutTruncated: true };
      const extra = yield* grep(paths).pipe(Effect.option);
      if (Option.isNone(extra) || extra.value.exitCode > 1)
        return { ...primary, stdoutTruncated: true };
      const fields = options.onlyMatching ? 4 : 3;
      const recordKey = (record: ReadonlyArray<string>) => `${record[0]}\0${record[1]}`;
      const originalKeys = new Set(
        parseGitGrepRecords(primary.stdout, fields, false).map(recordKey),
      );
      const added = parseGitGrepRecords(extra.value.stdout, fields, extra.value.stdoutTruncated)
        .filter((record) => !originalKeys.has(recordKey(record)))
        .map((record) => `${record.join("\0")}\n`)
        .join("");
      return {
        ...primary,
        exitCode: Math.min(primary.exitCode, extra.value.exitCode),
        stdout: primary.stdout + added,
        stdoutTruncated: extra.value.stdoutTruncated || paths.length < reincludedPaths.length,
      };
    }).pipe(
      Effect.asSome,
      Effect.mapError(
        (cause) =>
          new WorkspaceSearchIndexSearchFailed({
            cwd,
            queryLength: pattern.length,
            pageSize: options.pageSize,
            reason: cause.message,
            cause,
          }),
      ),
    );
  });

  // fff leaves out what `.ignore` files exclude, which git cannot evaluate; the nearest
  // `.ignore` that matches a path or one of its folders decides, as in decideByIgnoreFiles.
  const makeIgnoreFileFilter = () => {
    const decide = makeIgnoreFileDecider();
    return Effect.fn("WorkspaceSearchIndex.isExcludedByIgnoreFiles")(function* (
      relativePath: string,
    ) {
      const segments = relativePath.split("/");
      for (let depth = 1; depth <= segments.length; depth += 1) {
        const candidate = segments.slice(0, depth).join("/");
        if ((yield* decide(candidate, depth < segments.length)) === "ignored") return true;
      }
      return false;
    });
  };

  // fff's grep before its content index is ready opens every file itself, as slowly as the build.
  // None when git cannot search this folder (not a repository, git missing, no PCRE for a regex).
  const searchContentsWithGit = Effect.fn("WorkspaceSearchIndex.searchContentsWithGit")(function* (
    input: Omit<ProjectSearchContentsInput, "cwd">,
    // The probe passes git `-w` for exactly these searches, from the same rule.
    prefilterWholeWord: boolean,
  ): Effect.fn.Return<
    Option.Option<ProjectSearchContentsResult>,
    WorkspaceSearchIndexSearchFailed
  > {
    // Git would search a filter word (`src/ foo`, `foo *.ts`) as text, so filtered queries wait for
    // fff. A lone word only filters in regex mode.
    const words = input.query.trim().split(/\s+/);
    if (words.length > 1 && words.some(isGrepFilterWord)) return Option.none();
    let gitQuery = gitGrepQuery(input);
    const options = {
      // One past the cap, so a file with more hits than it is reported as truncated.
      maxMatchesPerFile: CONTENT_SEARCH_MAX_MATCHES_PER_FILE + 1,
      onlyMatching: false,
      pageSize: input.limit,
    };
    let regexMode = input.useRegex;
    let regexFallbackError: string | undefined;
    let result = yield* runGitGrep(gitQuery.pattern, { ...options, ...gitQuery });
    if (regexMode && Option.isSome(result) && result.value.exitCode === 128) {
      if (/USE_LIBPCRE|Perl-compatible/i.test(result.value.stderr)) return Option.none();
      // fff searches an invalid pattern as a literal and reports why.
      const firstErrorLine = result.value.stderr.trim().split("\n")[0] || "Invalid regex";
      regexFallbackError = firstErrorLine.replace(GIT_GREP_CRLF_REGEX_PREFIX, "");
      regexMode = false;
      gitQuery = gitGrepQuery({ ...input, useRegex: false });
      result = yield* runGitGrep(gitQuery.pattern, { ...options, ...gitQuery });
    }
    if (Option.isNone(result) || result.value.exitCode > 1) return Option.none();

    // Per line: the first match's byte column and every match's text, in order.
    const regexMatches = new Map<string, { readonly column: number; readonly texts: string[] }>();
    let rangesTruncated = false;
    if (regexMode) {
      // Ranges come from git too: running the user's pattern in JS could backtrack without bound.
      const ranges = yield* runGitGrep(gitQuery.pattern, {
        ...options,
        ...gitQuery,
        onlyMatching: true,
      });
      // Without ranges, whole-word filtering would drop every hit and report no matches.
      if (Option.isNone(ranges) || ranges.value.exitCode > 1) return Option.none();
      rangesTruncated = ranges.value.stdoutTruncated;
      if (ranges.value.exitCode === 0) {
        for (const record of parseGitGrepRecords(
          ranges.value.stdout,
          4,
          ranges.value.stdoutTruncated,
        )) {
          const [relativePath, lineNumber, column, text] = record as [
            string,
            string,
            string,
            string,
          ];
          const key = `${relativePath}\0${lineNumber}`;
          const lineMatches = regexMatches.get(key);
          if (lineMatches) lineMatches.texts.push(text);
          else regexMatches.set(key, { column: Number(column), texts: [text] });
        }
      }
    }
    const foldedLiteral = !regexMode && gitQuery.regexMode ? gitQuery.pattern : undefined;
    const literal = regexMode
      ? undefined
      : new RegExp(
          foldedLiteral ?? escapeRegExp(input.query),
          input.caseSensitive || foldedLiteral !== undefined ? "gu" : "giu",
        );

    const isExcludedByIgnoreFiles = makeIgnoreFileFilter();
    const matches: Array<ProjectSearchContentsResult["matches"][number]> = [];
    const seen = new Set<string>();
    const matchesPerFile = new Map<string, number>();
    let fileCapped = false;
    let rangesCutOff = false;
    let previousPath: string | undefined;
    let fileCandidates = 0;
    for (const record of parseGitGrepRecords(
      result.value.stdout,
      3,
      result.value.stdoutTruncated,
    )) {
      const [relativePath, lineNumber, rawLine] = record as [string, string, string];
      if (relativePath !== previousPath) {
        previousPath = relativePath;
        fileCandidates = 0;
      }
      if (yield* isExcludedByIgnoreFiles(relativePath)) continue;
      const key = `${relativePath}\0${lineNumber}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Lines past the cut-off of a truncated ranges run have no ranges; stop there instead.
      if (rangesTruncated && !regexMatches.has(key)) {
        rangesCutOff = true;
        break;
      }
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const lineContent = line.slice(
        0,
        splitsSurrogatePair(line, CONTENT_LINE_MAX_LENGTH)
          ? CONTENT_LINE_MAX_LENGTH - 1
          : CONTENT_LINE_MAX_LENGTH,
      );
      const ranges = literal
        ? findWordRanges(
            input.wholeWord ? line : lineContent,
            literal,
            input.wholeWord,
            lineContent.length,
          )
        : // A match can take in the `\r` of a CRLF line, which `line` leaves out.
          locateRegexMatches(rawLine, regexMatches.get(key))
            .flatMap(({ start, end }) =>
              start < line.length ? [{ start, end: Math.min(end, line.length) }] : [],
            )
            .filter((range) => !input.wholeWord || isWholeWordRange(line, range));
      const fileMatches = matchesPerFile.get(relativePath) ?? 0;
      // Git's -w treats non-ASCII letters as separators. If rejected rows used up -m,
      // the index must check for whole words later in the file.
      fileCandidates += 1;
      if (
        prefilterWholeWord &&
        fileCandidates === options.maxMatchesPerFile &&
        (ranges.length === 0 || fileMatches < CONTENT_SEARCH_MAX_MATCHES_PER_FILE)
      ) {
        if (!input.query.includes(" ")) return Option.none();
        fileCapped = true;
      }
      if (input.wholeWord && ranges.length === 0) continue;
      if (fileMatches >= CONTENT_SEARCH_MAX_MATCHES_PER_FILE) {
        fileCapped = true;
        continue;
      }
      matchesPerFile.set(relativePath, fileMatches + 1);
      matches.push({
        path: relativePath,
        lineNumber: Number(lineNumber),
        lineContent,
        // Like fff, a match that does not fit in the shown line keeps the line without its range.
        matchRanges: ranges.filter((range) => range.end <= lineContent.length),
      });
      if (matches.length > input.limit) break;
    }
    return Option.some({
      matches: matches.slice(0, input.limit),
      truncated:
        matches.length > input.limit || fileCapped || result.value.stdoutTruncated || rangesCutOff,
      ...(regexFallbackError !== undefined ? { regexFallbackError } : {}),
    });
  });

  const runSearch = Effect.fn("WorkspaceSearchIndex.runSearch")(function* <A>(
    query: string,
    pageSize: number,
    operation: "directorySearch" | "fileSearch" | "grep" | "mixedSearch",
    execute: (finder: FileFinderType) => Promise<Result<A>>,
    pinned?: FinderGeneration,
  ): Effect.fn.Return<A, WorkspaceSearchIndexSearchFailed> {
    // fff's searches wait on its picker lock, which its watcher can hold for minutes.
    const result = yield* Effect.tryPromise({
      try: () => callNative(pinned ?? active, execute),
      catch: (cause) =>
        new WorkspaceSearchIndexSearchFailed({
          cwd,
          queryLength: query.length,
          pageSize,
          reason: `FileFinder.${operation} rejected unexpectedly.`,
          cause,
        }),
    });
    if (!result.ok) {
      return yield* new WorkspaceSearchIndexSearchFailed({
        cwd,
        queryLength: query.length,
        pageSize,
        reason: result.error,
      });
    }
    return result.value;
  });

  // Pages are offsets into one finder's results, so every page comes from the same finder.
  const listIndexedDirectories = Effect.fn("WorkspaceSearchIndex.listIndexedDirectories")(
    function* () {
      return yield* withActiveFinder((generation) =>
        Effect.gen(function* () {
          const directories: string[] = [];
          // fff's pageIndex is an offset into the results, not a page number.
          for (let pageIndex = 0; ; pageIndex += SYMLINK_DIRECTORY_PAGE_SIZE) {
            const result = yield* Effect.promise(async () => {
              try {
                return await callNative(generation, (finder) =>
                  finder.directorySearchAsync("", {
                    maxThreads: 1,
                    pageIndex,
                    pageSize: SYMLINK_DIRECTORY_PAGE_SIZE,
                  }),
                );
              } catch {
                return undefined;
              }
            });
            if (!result?.ok) return directories;
            for (const item of result.value.items) {
              const directory = trimDirectorySeparator(
                toPosixPath(item.relativePath, hostIsWindows),
              );
              if (directory) directories.push(directory);
            }
            if (result.value.items.length < SYMLINK_DIRECTORY_PAGE_SIZE) return directories;
          }
        }),
      );
    },
  );

  /** Ignore rules belong to the repository that owns a path, so each one answers for its own. */
  const listGitIgnored = Effect.fn("WorkspaceSearchIndex.listGitIgnored")(function* (
    repository: string,
    entries: ReadonlyArray<ProjectEntry>,
    evidence: SearchEvidence,
  ) {
    const relativePaths = entries.map((entry) =>
      repository ? entry.path.slice(repository.length + 1) : entry.path,
    );
    // Bound each upload without dropping a repository's candidates. A completed
    // check-ignore failure applies to the whole group, never just its last batch.
    const batches: string[][] = [];
    let batch: string[] = [],
      bytes = 0;
    for (const relative of relativePaths) {
      const size = Buffer.byteLength(relative) + 1;
      if (size > PROBE_LIMITS.pathBytes + 1 || size > PROBE_LIMITS.stdinBytes)
        return yield* new WorkspaceSearchIndexSearchFailed({
          cwd,
          ...evidence,
          reason: "Git ignore candidate exceeds the limit.",
          cause: probeFailure("oversize"),
        });
      if (batch.length === PROBE_LIMITS.paths || bytes + size > PROBE_LIMITS.stdinBytes) {
        batches.push(batch);
        batch = [];
        bytes = 0;
      }
      batch.push(relative);
      bytes += size;
    }
    if (batch.length) batches.push(batch);
    const failedProbe = (cause: SearchGitProbeFailure) =>
      new WorkspaceSearchIndexSearchFailed({ cwd, ...evidence, reason: cause.message, cause });
    const ignored: string[] = [];
    for (const paths of batches) {
      const result = yield* Effect.result(
        probes.run({ kind: "ignoredCandidates", repository, paths }),
      );
      if (result._tag === "Success") {
        const output = result.success;
        if (output.exitCode === 1) continue;
        if (output.exitCode === 0 && !output.stdoutTruncated && !output.stdoutInvalidUtf8) {
          ignored.push(
            ...output.stdout
              .split("\0")
              .filter(Boolean)
              .map((relativePath) => (repository ? `${repository}/${relativePath}` : relativePath)),
          );
          continue;
        }
      } else if (result.failure.reason !== "process-failed") {
        return yield* failedProbe(result.failure);
      }

      // Git can exit before consuming stdin outside a repository. Require the
      // separate presence probe to prove absence even when the pipe write failed.
      const presence = yield* probes
        .run({ kind: "repositoryPresence", repository })
        .pipe(Effect.mapError(failedProbe));
      if (
        presence.exitCode === 128 &&
        /^fatal: not a git repository(?:[ :(.]|$)/i.test(presence.stderr) &&
        !presence.stderrTruncated &&
        !presence.stderrInvalidUtf8
      )
        return [];
      if (result._tag === "Failure") return yield* failedProbe(result.failure);
      if (presence.exitCode === 0 && !presence.stdoutTruncated && !presence.stdoutInvalidUtf8)
        return entries.map((entry) => entry.path);
      return yield* new WorkspaceSearchIndexSearchFailed({
        cwd,
        ...evidence,
        reason: "Repository presence is unavailable.",
        cause: probeFailure("process-failed"),
      });
    }
    return ignored;
  });

  const scanSymlinkEntries = Effect.fn("WorkspaceSearchIndex.scanSymlinkEntries")(function* (
    evidence: SearchEvidence,
  ) {
    const indexComplete = !(yield* isScanning);
    const directories = yield* listIndexedDirectories();
    const scanned = yield* Effect.forEach(
      ["", ...directories],
      (directory) => scanDirectory(fileSystem, path, cwd, root, directory),
      { concurrency: SYMLINK_SCAN_CONCURRENCY },
    );
    const candidates = scanned.flatMap((directory) => directory.links);
    const linkPaths = new Set(scanned.flatMap((directory) => directory.linkPaths));
    if (candidates.length === 0) return { entries: candidates, linkPaths, indexComplete };

    const ignoreFiles = scanned
      .flatMap(({ directory, ignoreFile }) =>
        ignoreFile === undefined ? [] : [{ directory, file: parseIgnoreFile(ignoreFile) }],
      )
      .toSorted((left, right) => right.directory.length - left.directory.length);
    const decisions = new Map(
      candidates.map((entry) => [entry.path, decideByIgnoreFiles(entry, ignoreFiles)]),
    );
    const repositories = [
      "",
      ...scanned.flatMap(({ directory, isRepository }) =>
        isRepository && directory ? [directory] : [],
      ),
    ].toSorted((left, right) => right.length - left.length);
    const entriesByRepository = Map.groupBy(
      candidates.filter((entry) => decisions.get(entry.path) === undefined),
      (entry) =>
        repositories.find(
          (repository) => isWithin(entry.path, repository) && entry.path !== repository,
        ) ?? "",
    );
    const ignored = new Set(
      (yield* Effect.forEach(
        entriesByRepository,
        ([repository, entries]) => listGitIgnored(repository, entries, evidence),
        { concurrency: 4 },
      )).flat(),
    );
    return {
      entries: candidates.filter((entry) =>
        decisions.get(entry.path) === undefined
          ? !ignored.has(entry.path)
          : decisions.get(entry.path) === "included",
      ),
      linkPaths,
      indexComplete,
    };
  });

  // One scan runs at a time and outlives the reads that started it. Only the first read waits for
  // it in full: after that a change or expiry marks the result stale, and reads wait briefly for
  // the rescan before answering from the last finished one, so file churn cannot stall search.
  type SymlinkScan = Effect.Success<ReturnType<typeof scanSymlinkEntries>>;
  let lastSymlinkScan: SymlinkScan | undefined;
  let lastSymlinkScanExpiresAt: number | undefined;
  let pendingSymlinkScan:
    | Deferred.Deferred<SymlinkScan, WorkspaceSearchIndexSearchFailed>
    | undefined;
  let symlinkScanStale = false;
  let knownLinkPaths: ReadonlySet<string> = new Set();
  const invalidateSymlinkScan = () => {
    symlinkScanStale = true;
  };
  const isKnownLink = (absolutePath: string) =>
    [cwd, root].some((base) =>
      knownLinkPaths.has(toPosixPath(path.relative(base, absolutePath), hostIsWindows)),
    );
  const onWatchBatch = (events: ReadonlyArray<WatchEvent>) => {
    // fff reports a link replaced in place as `modified`, so edits to known links count too.
    const editsOnly = events.every(
      (event) =>
        event.kind === "modified" &&
        !/(^|[\\/])\.(git)?ignore$/.test(event.path) &&
        !isKnownLink(event.path),
    );
    if (!editsOnly) invalidateSymlinkScan();
  };
  // fff refuses subscriptions until its watcher is up, which can trail the initial scan, so
  // each read retries until one is in place. Subscribing waits on fff's picker lock, which its
  // watcher holds while it indexes a new folder, so it runs off the JS thread.
  let unwatch: WatchUnsubscribe | undefined;
  yield* Effect.addFinalizer(() => Effect.sync(() => unwatch?.()));
  const ensureWatching = Effect.fn("WorkspaceSearchIndex.ensureWatching")(function* () {
    if (unwatch) return true;
    const generation = active;
    const result = yield* Effect.promise(() =>
      callNative(generation, (finder) => finder.watchAsync(onWatchBatch)).catch(() => undefined),
    );
    if (result?.ok) {
      // A replacement promoted meanwhile owns its own watcher; this subscription is stale.
      if (active === generation) unwatch = result.value;
      else result.value();
    }
    return unwatch !== undefined;
  });
  const indexScope = yield* Effect.scope;
  const startSymlinkScan = Effect.fn("WorkspaceSearchIndex.startSymlinkScan")(function* (
    evidence: SearchEvidence,
  ) {
    const lease = yield* probes.beginScan.pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceSearchIndexSearchFailed({ cwd, ...evidence, reason: cause.message, cause }),
      ),
    );
    symlinkScanStale = false;
    const done = yield* Deferred.make<SymlinkScan, WorkspaceSearchIndexSearchFailed>();
    pendingSymlinkScan = done;
    const scanDeadline =
      (yield* Clock.currentTimeMillis) + PROBE_LIMITS.residentMs - PROBE_LIMITS.cancelReserveMs;
    yield* Effect.gen(function* () {
      // Subscribing before the scan starts means no change during it goes unseen.
      const watched = yield* ensureWatching();
      const result = yield* scanSymlinkEntries(evidence);
      // Check the independent scan lifetime before publishing, including scans
      // whose final operation happened to require no Git probe.
      if ((yield* Clock.currentTimeMillis) >= scanDeadline)
        return yield* new WorkspaceSearchIndexSearchFailed({
          cwd,
          ...evidence,
          reason: "Resident scan lease expired.",
          cause: probeFailure("deadline"),
        });
      yield* lease.end.pipe(
        Effect.mapError(
          (cause) =>
            new WorkspaceSearchIndexSearchFailed({
              cwd,
              ...evidence,
              reason: cause.message,
              cause,
            }),
        ),
      );
      lastSymlinkScan = result;
      knownLinkPaths = result.linkPaths;
      // Without a watcher, or before fff has seen every folder, the result is kept only briefly.
      lastSymlinkScanExpiresAt =
        watched && result.indexComplete
          ? undefined
          : (yield* Clock.currentTimeMillis) + UNWATCHED_SYMLINK_SCAN_TTL_MS;
      return result;
    }).pipe(
      Effect.provideService(CurrentProbeOwner, lease.owner),
      Effect.timeoutOrElse({
        duration: PROBE_LIMITS.residentMs - PROBE_LIMITS.cancelReserveMs,
        orElse: () =>
          Effect.fail(
            new WorkspaceSearchIndexSearchFailed({
              cwd,
              ...evidence,
              reason: "Resident scan lease expired.",
              cause: probeFailure("deadline"),
            }),
          ),
      }),
      Effect.ensuring(lease.end.pipe(Effect.orDie)),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          pendingSymlinkScan = undefined;
          if (exit._tag === "Failure") symlinkScanStale = true;
        }).pipe(Effect.andThen(Deferred.done(done, exit))),
      ),
      // The grant-to-fork handoff is masked; the independent scan body must
      // still observe its own timeout and index-scope cancellation.
      Effect.interruptible,
      Effect.forkIn(indexScope),
    );
    return done;
  }, Effect.uninterruptible);
  const listSymlinkEntries = Effect.fn("WorkspaceSearchIndex.listSymlinkEntries")(function* (
    evidence: SearchEvidence,
  ) {
    if (
      lastSymlinkScanExpiresAt !== undefined &&
      (yield* Clock.currentTimeMillis) >= lastSymlinkScanExpiresAt
    ) {
      symlinkScanStale = true;
    }
    const pending =
      pendingSymlinkScan ??
      (lastSymlinkScan === undefined || symlinkScanStale
        ? yield* startSymlinkScan(evidence)
        : undefined);
    let result = lastSymlinkScan;
    if (pending && result === undefined) {
      result = yield* Deferred.await(pending);
    } else if (pending) {
      const fresh = yield* Deferred.await(pending).pipe(Effect.timeoutOption(SYMLINK_RESCAN_WAIT));
      if (Option.isSome(fresh)) result = fresh.value;
    }
    if (result === undefined)
      return yield* Effect.die("The symlink scan finished without a result.");
    return {
      // Git's ignore rules hide a link the same way searchVisible hides the files it indexes.
      entries: result.entries.filter(
        (entry) => !isIgnoredPath(ignoredPaths, entry.path, hostIsWindows),
      ),
      linkPaths: result.linkPaths,
    };
  });

  // Grows the first page until hidden entries can no longer crowd visible ones out of it.
  const searchVisible = Effect.fn("WorkspaceSearchIndex.searchVisible")(function* <I, Metadata>(
    query: string,
    pageSize: number,
    operation: "directorySearch" | "fileSearch" | "mixedSearch",
    execute: (
      finder: FileFinderType,
      pageSize: number,
    ) => Promise<Result<SearchPage<I> & Metadata>>,
    pathOf: (item: I) => string,
  ): Effect.fn.Return<SearchPage<I> & Metadata, WorkspaceSearchIndexSearchFailed> {
    let size = pageSize;
    while (true) {
      const fetchSize = size;
      const result = yield* runSearch(query, fetchSize, operation, (finder) =>
        execute(finder, fetchSize),
      );
      const items = result.items.filter(
        (item) => !isIgnoredPath(ignoredPaths, pathOf(item), hostIsWindows),
      );
      if (ignoredPaths.size === 0 && items.length === result.items.length) return result;
      if (
        items.length >= pageSize ||
        result.items.length >= result.totalMatched ||
        fetchSize >= WORKSPACE_INDEX_PAGE_SIZE
      ) {
        return {
          ...result,
          items,
          totalMatched: result.totalMatched - (result.items.length - items.length),
        };
      }
      size = Math.min(WORKSPACE_INDEX_PAGE_SIZE, fetchSize * 4);
    }
  });

  const refreshPermit = yield* Semaphore.make(1);
  let lastRefreshStartedAt: number | undefined;
  const refreshFailed = (cause: { readonly message: string }) =>
    new WorkspaceSearchIndexRefreshFailed({ cwd, reason: cause.message, cause });
  // fff's progress read waits on its picker lock, which a warming finder can hold, so it is
  // shared by every caller and never waited on for long: the active finder keeps answering.
  let readinessProbe:
    | { readonly generation: FinderGeneration; readonly settled: Promise<boolean> }
    | undefined;
  const isReplacementReady = (generation: FinderGeneration) =>
    Effect.promise(() => {
      if (readinessProbe?.generation !== generation) {
        const probe = {
          generation,
          settled: callNative(generation, (finder) => finder.getScanProgressAsync()).then(
            (progress) =>
              progress.ok && !progress.value.isScanning && progress.value.isWarmupComplete,
            () => false,
          ),
        };
        readinessProbe = probe;
        void probe.settled.then(() => {
          if (readinessProbe === probe) readinessProbe = undefined;
        });
      }
      return readinessProbe.settled;
    }).pipe(
      Effect.timeoutOption(REPLACEMENT_READINESS_WAIT),
      Effect.map((ready) => Option.isSome(ready) && ready.value),
    );
  // Ignore state is read here, inside the request that needs it, and swapped in together with
  // the finder; the previous finder goes once its pending native calls and pinned operations end.
  const promoteReplacement = Effect.fn("WorkspaceSearchIndex.promoteReplacement")(function* (
    replacement: FinderGeneration,
  ) {
    const loaded = yield* loadIgnoredPaths().pipe(Effect.mapError(refreshFailed));
    // Not interruptible: reads see the old state or all of the new, and no finder loses its owner.
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const previous = active;
        active = replacement;
        if (pendingReplacement === replacement) pendingReplacement = undefined;
        ({ ignored: ignoredPaths, reincluded: reincludedPaths } = loaded);
        contentIndexPending = false;
        // The previous finder's subscription ends with it; the next read subscribes on the new one.
        const unwatchPrevious = unwatch;
        unwatch = undefined;
        invalidateSymlinkScan();
        yield* Effect.sync(() => unwatchPrevious?.()).pipe(
          Effect.ensuring(retireGeneration(previous)),
        );
      }),
    );
  });
  // Holding the refresh permit, promotes the warming replacement if it is ready by now.
  const promoteWhenReady = Effect.suspend(() => {
    const candidate = pendingReplacement;
    return candidate
      ? isReplacementReady(candidate).pipe(
          Effect.flatMap((ready) => (ready ? promoteReplacement(candidate) : Effect.void)),
        )
      : Effect.void;
  });
  // A search that finds the replacement ready adopts it, so a refresh that outlasted its wait
  // takes effect without another refresh. A refresh in progress, or a failure, leaves it for later.
  const adoptReadyReplacement = Effect.suspend(() =>
    pendingReplacement
      ? refreshPermit.withPermitsIfAvailable(1)(promoteWhenReady).pipe(Effect.ignore)
      : Effect.void,
  );
  const refreshIndex = Effect.fn("WorkspaceSearchIndex.refreshIndex")(function* (
    mode?: "passive",
    options?: { readonly keepWarmingOnTimeout: boolean },
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (mode === "passive") {
      // A replacement still warming from an earlier timeout is the refresh in progress.
      if (pendingReplacement) return yield* promoteWhenReady;
      if (
        lastRefreshStartedAt !== undefined &&
        now - lastRefreshStartedAt < PASSIVE_REFRESH_INTERVAL_MS
      )
        return;
      if (yield* isScanning) return;
    }
    // A content rescan can retain stale native file bytes or miss newly created files, and
    // restarting the live index leaves it empty while it rebuilds. So a strict content refresh
    // warms a separate finder and promotes it only once it is ready: reads keep the previous
    // index until then, and keep it if the replacement fails or is cancelled.
    if (mode !== "passive" && variant === "content") {
      // The caller needs writes made before this call, which an earlier replacement can miss.
      yield* retirePending;
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const replacement = yield* Effect.acquireRelease(
            createFinder(cwd, variant, qualification).pipe(
              Effect.map(makeGeneration),
              Effect.mapError(
                (cause) =>
                  new WorkspaceSearchIndexRefreshFailed({ cwd, reason: cause.reason, cause }),
              ),
            ),
            // Cancellation and failure end here too, after readiness has settled; promotion and
            // a timeout the caller tolerates hand the finder to the index instead.
            (generation) =>
              generation === active || generation === pendingReplacement
                ? Effect.void
                : retireGeneration(generation),
          );
          lastRefreshStartedAt = now;
          yield* waitForIndexReady(
            cwd,
            replacement,
            ({ reason, cause }) => new WorkspaceSearchIndexRefreshFailed({ cwd, reason, cause }),
          ).pipe(
            Effect.catchTags({
              WorkspaceSearchIndexScanTimedOut: (timedOut) =>
                Effect.sync(() => {
                  // A read can adopt this finder once it completes a refresh whose wait expired.
                  if (options?.keepWarmingOnTimeout) pendingReplacement = replacement;
                }).pipe(Effect.andThen(Effect.fail(timedOut))),
            }),
          );
          yield* promoteReplacement(replacement);
        }),
      );
    }
    const result = yield* Effect.tryPromise({
      try: () => callNative(active, (finder) => finder.scanFilesAsync()),
      catch: (cause) =>
        new WorkspaceSearchIndexRefreshFailed({
          cwd,
          reason: "FileFinder.scanFilesAsync rejected unexpectedly.",
          cause,
        }),
    }).pipe(Effect.uninterruptible);
    if (!result.ok) {
      return yield* new WorkspaceSearchIndexRefreshFailed({
        cwd,
        reason: result.error,
      });
    }
    lastRefreshStartedAt = now;
    // A rescan that outlasts the wait keeps running, and the finder answers
    // from its previous index until it finishes, so the index stays usable.
    yield* waitForIndexReady(
      cwd,
      active,
      ({ reason, cause }) =>
        new WorkspaceSearchIndexRefreshFailed({
          cwd,
          reason,
          cause,
        }),
    );
    ({ ignored: ignoredPaths, reincluded: reincludedPaths } = yield* loadIgnoredPaths().pipe(
      Effect.mapError(refreshFailed),
    ));
    invalidateSymlinkScan();
  });

  // A timeout here is a failure the caller sees; its replacement is retired with it.
  const refreshContent: WorkspaceSearchIndex["Service"]["refreshContent"] = () =>
    refreshPermit.withPermit(refreshIndex());

  const refresh: WorkspaceSearchIndex["Service"]["refresh"] = (mode) =>
    (mode === "passive"
      ? refreshPermit.withPermitsIfAvailable(1)(refreshIndex(mode)).pipe(Effect.asVoid)
      : refreshPermit.withPermit(refreshIndex(undefined, { keepWarmingOnTimeout: true }))
    ).pipe(Effect.catchTags({ WorkspaceSearchIndexScanTimedOut: () => Effect.void }));

  const list: WorkspaceSearchIndex["Service"]["list"] = Effect.fn("WorkspaceSearchIndex.list")(
    function* () {
      yield* adoptReadyReplacement;
      const incompleteBeforeQuery = yield* hasIncompleteInitialScan();
      const result = yield* searchVisible(
        "",
        WORKSPACE_INDEX_PAGE_SIZE,
        "mixedSearch",
        (finder, pageSize) => finder.mixedSearchAsync("", { maxThreads: 1, pageSize }),
        mixedItemPath,
      );
      const mapped = mapMixedSearchResult(result, WORKSPACE_INDEX_MAX_ENTRIES, hostIsWindows);
      const symlinks = yield* listSymlinkEntries({
        queryLength: 0,
        pageSize: WORKSPACE_INDEX_PAGE_SIZE,
      });
      // fff's watcher can index a link the scan rejected; only accepted links are listed.
      const indexed = mapped.entries.filter((entry) => !symlinks.linkPaths.has(entry.path));
      const sortedEntries = withDirectoryAncestors([...indexed, ...symlinks.entries]).toSorted(
        (left, right) => left.path.localeCompare(right.path),
      );
      const entries = sortedEntries.slice(0, WORKSPACE_INDEX_MAX_ENTRIES);
      return {
        entries,
        truncated:
          incompleteBeforeQuery || mapped.truncated || entries.length < sortedEntries.length,
      };
    },
  );

  const searchNames = Effect.fn("WorkspaceSearchIndex.searchNames")(function* (
    query: string,
    limit: number,
    kind: ProjectEntryKind | undefined,
    imageOnly: boolean | undefined,
    evidence: SearchEvidence,
  ) {
    const { entries: allSymlinks, linkPaths } = yield* listSymlinkEntries(evidence);
    const symlinks = allSymlinks.filter((entry) =>
      imageOnly
        ? entry.kind === "file" && isProjectFaviconPath(entry.path)
        : kind === undefined || entry.kind === kind,
    );
    // Index results that are filtered-out links get dropped in the merge, so fetch past them.
    const indexLimit = limit + linkPaths.size - symlinks.length;
    const pageSize = Math.max(1, indexLimit + 1);
    const merge = (indexed: ProjectSearchEntriesResult) =>
      mergeSymlinkMatches(indexed, linkPaths, symlinks, query, limit);
    if (kind === "file" || imageOnly) {
      const searchFiles = (fileQuery: string, size: number) =>
        searchVisible(
          query,
          size,
          "fileSearch",
          (finder, fetchSize) =>
            finder.fileSearchAsync(fileQuery, { maxThreads: 1, pageSize: fetchSize }),
          (item: FileItem) => item.relativePath,
        );
      // Adding a constraint changes fff's lone-path parse; offset pages can skip tied matches.
      if (imageOnly && isLoneFuzzyPath(query)) {
        const result = yield* searchFiles(query, WORKSPACE_INDEX_PAGE_SIZE);
        return merge(mapFileSearchResult(result, indexLimit, hostIsWindows, true));
      }
      let result = yield* searchFiles(
        imageOnly ? `${query} ${IMAGE_SEARCH_CONSTRAINT}` : query,
        pageSize,
      );
      if (
        imageOnly &&
        query.trim() &&
        result.totalFiles > FFF_FILENAME_FALLBACK_MAX_MATCHES &&
        result.totalMatched > 0
      ) {
        const unfiltered = yield* runSearch(query, 1, "fileSearch", (finder) =>
          finder.fileSearchAsync(query, { maxThreads: 1, pageSize: 1 }),
        );
        if (unfiltered.totalMatched > FFF_FILENAME_FALLBACK_MAX_MATCHES) {
          result = yield* searchFiles(query, WORKSPACE_INDEX_PAGE_SIZE);
        }
      }
      return merge(mapFileSearchResult(result, indexLimit, hostIsWindows, imageOnly));
    }
    if (kind === "directory") {
      const result = yield* searchVisible(
        query,
        pageSize,
        "directorySearch",
        (finder, size) => finder.directorySearchAsync(query, { maxThreads: 1, pageSize: size }),
        (item) => item.relativePath,
      );
      return merge(mapDirectorySearchResult(result, indexLimit, hostIsWindows));
    }
    const result = yield* searchVisible(
      query,
      pageSize,
      "mixedSearch",
      (finder, size) => finder.mixedSearchAsync(query, { maxThreads: 1, pageSize: size }),
      mixedItemPath,
    );
    return merge(mapMixedSearchResult(result, indexLimit, hostIsWindows));
  });

  const search: WorkspaceSearchIndex["Service"]["search"] = Effect.fn(
    "WorkspaceSearchIndex.search",
  )(function* (rawQuery, limit, kind, imageOnly) {
    // fff parses any word containing "[" or "{" as a glob and has no escape for them; fuzzy
    // matching is subsequence-based, so dropping them still matches "[id]" and "a{b}" paths.
    // "{" is dropped only when the query finds nothing as a glob, so "*.{ts,tsx}" keeps working.
    const query = lowercasePlainWords(rawQuery.replaceAll("[", ""));
    yield* adoptReadyReplacement;
    const incompleteBeforeQuery = yield* hasIncompleteInitialScan();
    // A resident scan keeps the triggering read's budget, including if another
    // read later shares its pending result. Native page failures use runSearch's actual size.
    const evidence = {
      queryLength: rawQuery.length,
      pageSize: imageOnly ? WORKSPACE_INDEX_PAGE_SIZE : Math.max(1, limit + 1),
    };
    let mapped = yield* searchNames(query, limit, kind, imageOnly, evidence);
    if (mapped.entries.length === 0 && query.includes("{")) {
      const fuzzyQuery = lowercasePlainWords(query.replaceAll("{", ""));
      mapped = yield* searchNames(fuzzyQuery, limit, kind, imageOnly, evidence);
    } else if (mapped.entries.length === 0 && query.includes("?")) {
      // fff reads a word with "?" as a glob for the whole path. A "?" also ends a question
      // ("@src/main.ts?"), so only paths that hold one count.
      const fuzzyQuery = lowercasePlainWords(query.replaceAll("?", ""));
      const { entries, truncated } = yield* searchNames(
        fuzzyQuery,
        limit,
        kind,
        imageOnly,
        evidence,
      );
      const named = entries.filter((entry) => entry.path.includes("?"));
      mapped = { entries: named, truncated: truncated && named.length > 0 };
    }
    return { ...mapped, truncated: incompleteBeforeQuery || mapped.truncated };
  });

  // A grep cursor only means something to the finder that issued it, so one search stays on one
  // finder even if a refresh promotes a replacement partway through its pages.
  const searchContentsOn = Effect.fn("WorkspaceSearchIndex.searchContentsOn")(function* (
    generation: FinderGeneration,
    input: Omit<ProjectSearchContentsInput, "cwd">,
  ) {
    const wordRegex =
      input.wholeWord && input.useRegex ? simplifyWholeWordRegex(input.query) : undefined;
    if (wordRegex === "") return { matches: [], truncated: false };
    const wholeWordQuery = splitWholeWordQuery(input);
    const indexReady = yield* isContentIndexReady(generation);
    if (!indexReady) {
      const gitResult = yield* searchContentsWithGit(input, wholeWordQuery !== undefined);
      if (Option.isSome(gitResult)) return gitResult.value;
      yield* waitForIndexReady(
        cwd,
        generation,
        ({ reason, cause }) =>
          new WorkspaceSearchIndexSearchFailed({
            cwd,
            queryLength: input.query.length,
            pageSize: input.limit,
            reason,
            cause,
          }),
      );
      contentIndexPending = false;
    }
    const wholeWordPrefilter = wholeWordQuery
      ? buildWholeWordPrefilter(input, wholeWordQuery)
      : undefined;
    // After git's ASCII word check fell short, go straight to the exact boundaries.
    let { searchQuery, regexMode } = wholeWordPrefilter
      ? {
          searchQuery: indexReady ? wholeWordPrefilter.pattern : wholeWordPrefilter.exact,
          regexMode: true,
        }
      : buildContentSearchQuery(wordRegex === undefined ? input : { ...input, query: wordRegex });
    // Wrapping makes some invalid regexes valid (`a)|(b`), so fff compiles the regex as typed first.
    // It reports an invalid one whenever it returns lines for it.
    let wordQuery =
      regexMode && input.wholeWord && !wholeWordPrefilter
        ? buildWholeWordRegexPrefilter(searchQuery)
        : undefined;
    if (wordQuery !== undefined) {
      const typedQuery = searchQuery;
      const typed = yield* runSearch(
        input.query,
        input.limit,
        "grep",
        (finder) =>
          finder.grepAsync(typedQuery, {
            mode: "regex",
            smartCase: false,
            maxMatchesPerFile: 1,
            pageSize: 1,
            timeBudgetMs: CONTENT_SEARCH_TIME_BUDGET_MS,
            enforceTimeBudget: true,
          }),
        generation,
      );
      if (typed.regexFallbackError !== undefined) wordQuery = undefined;
      else if (typed.items.length === 0 && typed.nextCursor === null) {
        return { matches: [], truncated: false };
      }
    }
    // Grep cursors advance per file; whole-word filtering needs enough raw candidates before advancing.
    const rawPageSize = input.wholeWord
      ? Math.max(input.limit, CONTENT_SEARCH_MAX_MATCHES_PER_FILE)
      : input.limit;
    const matchesPerFile = new Map<string, number>();
    let fileCapped = false;
    const grepPage = (
      cursor: GrepCursor | null,
      budget: { readonly timeBudgetMs: number; readonly enforceTimeBudget: true },
    ) =>
      runSearch(
        input.query,
        input.limit,
        "grep",
        (finder) =>
          finder.grepAsync(wordQuery ?? searchQuery, {
            mode: regexMode ? "regex" : "plain",
            smartCase: !input.caseSensitive && !regexMode,
            maxMatchesPerFile: Math.min(CONTENT_SEARCH_MAX_MATCHES_PER_FILE, rawPageSize) + 1,
            pageSize: rawPageSize,
            cursor,
            ...budget,
          }),
        generation,
      );
    const lineKey = (match: GrepMatch) => `${match.relativePath}\0${match.lineNumber}`;
    const result = yield* collectContentSearchPages({
      limit: input.limit,
      searchPage: (cursor, budget) =>
        grepPage(cursor, budget).pipe(
          Effect.flatMap((result) => {
            const { regexFallbackError } = result;
            if (
              !regexMode ||
              regexFallbackError === undefined ||
              // fff searches an invalid pattern as a literal, which would keep our flags or escapes.
              (input.caseSensitive &&
                !wholeWordPrefilter &&
                searchQuery === (wordRegex ?? input.query))
            )
              return Effect.succeed(result);
            ({ searchQuery, regexMode } = buildContentSearchQuery({ ...input, useRegex: false }));
            wordQuery = undefined;
            // A failed internal prefilter is retried at the same cursor and does not turn
            // the user's literal search into a regex error.
            return grepPage(cursor, budget).pipe(
              Effect.map((literal) =>
                wholeWordPrefilter
                  ? literal
                  : {
                      ...literal,
                      regexFallbackError: stripInternalRegexFlags(regexFallbackError),
                    },
              ),
            );
          }),
          // ASCII boundaries admit non-ASCII neighbours. If those used up a file's cap, use exact
          // boundaries before the cursor moves past the file.
          Effect.flatMap((result) => {
            if (
              wholeWordPrefilter === undefined ||
              !regexMode ||
              searchQuery === wholeWordPrefilter.exact ||
              result.items.length <= CONTENT_SEARCH_MAX_MATCHES_PER_FILE
            )
              return Effect.succeed(result);
            const byFile = Map.groupBy(result.items, (match) => match.relativePath);
            if (
              !byFile
                .values()
                .some(
                  (lines) =>
                    lines.length > CONTENT_SEARCH_MAX_MATCHES_PER_FILE &&
                    lines.some(
                      (match) =>
                        findWordRanges(
                          match.lineContent,
                          wholeWordPrefilter.word,
                          true,
                          match.lineContent.length,
                          wholeWordPrefilter.overlapping,
                        ).length === 0,
                    ),
                )
            )
              return Effect.succeed(result);
            searchQuery = wholeWordPrefilter.exact;
            return grepPage(cursor, budget);
          }),
        ),
      // fff reports raw file byte offsets in matchRanges, so lines with invalid UTF-8 need their
      // original bytes to map ranges onto the decoded text. Whole-word hits at or past the line
      // preview are checked against the file or confirmed by fff over the same page.
      preparePage: Effect.fnUntraced(function* (items, page) {
        const usesWordRanges = wholeWordPrefilter !== undefined && regexMode;
        const visibleItems = items.filter(
          (match) => !isIgnoredPath(ignoredPaths, match.relativePath, hostIsWindows),
        );
        const rawLineMatches = usesWordRanges
          ? []
          : visibleItems.filter(
              (match) => match.matchRanges.length > 0 && match.lineContent.includes("\uFFFD"),
            );
        const rawLines =
          rawLineMatches.length > 0
            ? yield* readRawLinesForMatches(cwd, path, rawLineMatches)
            : undefined;
        const itemRanges = new Map<GrepMatch, Array<{ start: number; end: number }>>();
        for (const match of visibleItems) {
          itemRanges.set(
            match,
            (usesWordRanges
              ? findWordRanges(
                  match.lineContent,
                  wholeWordPrefilter.word,
                  true,
                  match.lineContent.length,
                  wholeWordPrefilter.overlapping,
                )
              : mapContentMatchRanges(match.lineContent, match.matchRanges, rawLines?.get(match))
            ).filter((range) => !input.wholeWord || isWholeWordRange(match.lineContent, range)),
          );
        }
        const confirmedLines = new Set<string>();
        if (!input.wholeWord) return { itemRanges, confirmedLines };

        const edgeMatches = visibleItems.filter(
          (match) =>
            itemRanges.get(match)!.some((range) => range.end === match.lineContent.length) &&
            mayHaveMoreLineContent(match.lineContent),
        );
        if (edgeMatches.length > 0) {
          // A UTF-8 character can straddle the cut. Read enough bytes to check it in full.
          const extendedLines = yield* readRawLinesForMatches(
            cwd,
            path,
            edgeMatches,
            FFF_LINE_PREVIEW_BYTES + 4,
          );
          for (const match of edgeMatches) {
            const line = extendedLines.get(match)?.toString("utf8");
            itemRanges.set(
              match,
              itemRanges
                .get(match)!
                .filter(
                  (range) =>
                    range.end < match.lineContent.length ||
                    (line !== undefined && isWholeWordRange(line, range)),
                ),
            );
          }
        }
        // A hit past the preview has no range to check, so fff checks the whole line instead, over
        // the same page. A line it does not return again is dropped, as before.
        if (
          page.result.regexFallbackError === undefined &&
          visibleItems.some(
            (match) =>
              itemRanges.get(match)!.length === 0 && mayHaveMoreLineContent(match.lineContent),
          )
        ) {
          // A plain query is checked as the same text, escaped, with the case rule plain search takes.
          const confirmationQuery =
            wholeWordPrefilter?.exact ??
            buildWholeWordRegex(
              regexMode
                ? searchQuery
                : `(?${input.caseSensitive ? "" : "i"}:${escapeRegExp(input.query)})`,
              wordRegex !== undefined,
            );
          const confirmation =
            confirmationQuery === searchQuery
              ? page.result
              : yield* runSearch(
                  input.query,
                  input.limit,
                  "grep",
                  (finder) =>
                    finder.grepAsync(confirmationQuery, {
                      mode: "regex",
                      smartCase: false,
                      maxMatchesPerFile:
                        Math.min(CONTENT_SEARCH_MAX_MATCHES_PER_FILE, rawPageSize) + 1,
                      pageSize: rawPageSize,
                      cursor: page.cursor,
                      timeBudgetMs: CONTENT_SEARCH_TIME_BUDGET_MS,
                      enforceTimeBudget: true,
                    }),
                  generation,
                );
          if (confirmation.regexFallbackError === undefined) {
            for (const match of confirmation.items) confirmedLines.add(lineKey(match));
          }
        }
        return { itemRanges, confirmedLines };
      }),
      mapMatch: (
        match,
        page: {
          readonly itemRanges: ReadonlyMap<
            GrepMatch,
            ReadonlyArray<{ start: number; end: number }>
          >;
          readonly confirmedLines: ReadonlySet<string>;
        },
      ) => {
        const matchRanges = page.itemRanges.get(match);
        // Ignored paths have no ranges entry.
        if (matchRanges === undefined) return undefined;
        if (
          input.wholeWord &&
          matchRanges.length === 0 &&
          (!page.confirmedLines.has(lineKey(match)) ||
            (wordRegex === undefined && !mayHaveMoreLineContent(match.lineContent)))
        )
          return undefined;
        const matchPath = toPosixPath(match.relativePath, hostIsWindows);
        const fileMatches = matchesPerFile.get(matchPath) ?? 0;
        if (fileMatches >= CONTENT_SEARCH_MAX_MATCHES_PER_FILE) {
          fileCapped = true;
          return undefined;
        }
        matchesPerFile.set(matchPath, fileMatches + 1);
        return {
          path: matchPath,
          lineNumber: match.lineNumber,
          lineContent: match.lineContent,
          matchRanges,
        };
      },
    });
    // A file with more hits than the per-file cap is truncated even when every page was read.
    return fileCapped ? { ...result, truncated: true } : result;
  });

  const searchContents: WorkspaceSearchIndex["Service"]["searchContents"] = (input) =>
    adoptReadyReplacement.pipe(
      Effect.andThen(withActiveFinder((generation) => searchContentsOn(generation, input))),
    );

  return {
    list,
    refresh,
    refreshContent,
    search,
    searchContents,
    status: async () => {
      const progress = await callNative(active, (finder) => finder.getScanProgressAsync());
      if (!progress.ok) throw new Error("Native scan state unavailable.");
      return {
        scanning: progress.value.isScanning,
        warmupComplete: progress.value.isWarmupComplete,
      };
    },
  };
});
