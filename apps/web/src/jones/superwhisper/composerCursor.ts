import { collectComposerPromptInlineTokens } from "@t3tools/client-runtime/composer-editor/mentions";
import {
  getSuperwhisperTargetKey,
  type SuperwhisperTarget,
} from "@t3tools/contracts/jones/superwhisper";
import { replaceTextRange } from "@t3tools/shared/composerTrigger";
import type { ComposerThreadTarget } from "../../composerDraftStore";

export interface ComposerCursorSelection {
  readonly start: number;
  readonly end: number;
}

export interface RecordedComposerCursor {
  readonly selection: ComposerCursorSelection;
  /** Prompt text when observed in this window; null when rehydrated from storage alone. */
  readonly text: string | null;
  readonly length: number;
  readonly hash: string;
  readonly updatedAt: number;
}

export interface SuperwhisperTranscriptInsertion {
  readonly prompt: string;
  /** Exact span in `prompt` occupied by the inserted text and any boundary spacing added around it. */
  readonly insertedRange: ComposerCursorSelection;
  readonly usedRecordedCursor: boolean;
}

interface PersistedComposerCursor {
  readonly start: number;
  readonly end: number;
  readonly length: number;
  readonly hash: string;
  readonly updatedAt: number;
}

const STORAGE_KEY = "jones.superwhisper.composerCursor.v1";
const MAX_ENTRIES = 64;

const SPACELESS_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

const memory = new Map<string, RecordedComposerCursor>();
let suppressRecordingDepth = 0;

/** Runs programmatic focus moves without overwriting the chat's remembered cursor. */
export function withoutRecordingComposerCursor<T>(run: () => T): T {
  suppressRecordingDepth += 1;
  try {
    return run();
  } finally {
    suppressRecordingDepth -= 1;
  }
}

/** Fast deterministic 64-bit FNV-1a fingerprint so storage verifies prompt identity without keeping prompt text. */
function hashPrompt(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (index & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function getStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  if (typeof globalThis.localStorage === "undefined") return null;
  const storage = globalThis.localStorage;
  if (
    typeof storage.getItem !== "function" ||
    typeof storage.setItem !== "function" ||
    typeof storage.removeItem !== "function"
  ) {
    return null;
  }
  return storage;
}

function parsePersisted(value: unknown): PersistedComposerCursor | null {
  if (typeof value !== "object" || value === null) return null;
  const { start, end, length, hash, updatedAt } = value as Record<string, unknown>;
  if (
    typeof start !== "number" ||
    !Number.isInteger(start) ||
    start < 0 ||
    typeof end !== "number" ||
    !Number.isInteger(end) ||
    end < start ||
    typeof length !== "number" ||
    !Number.isInteger(length) ||
    length < end ||
    typeof hash !== "string" ||
    hash.length === 0 ||
    typeof updatedAt !== "number" ||
    !Number.isFinite(updatedAt)
  ) {
    return null;
  }
  return { start, end, length, hash, updatedAt };
}

function readPersistedMap(): Map<string, PersistedComposerCursor> {
  const result = new Map<string, PersistedComposerCursor>();
  const storage = getStorage();
  if (!storage) return result;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return result;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return result;
    for (const [key, value] of Object.entries(parsed)) {
      const entry = parsePersisted(value);
      if (entry) result.set(key, entry);
    }
  } catch {
    // Unreadable storage falls back to appending at the end.
  }
  return result;
}

function writePersistedMap(entries: Map<string, PersistedComposerCursor>) {
  const storage = getStorage();
  if (!storage) return;
  try {
    while (entries.size > MAX_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    if (entries.size === 0) storage.removeItem(STORAGE_KEY);
    else storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Without storage, cursor positions still work in this window.
  }
}

function clampOffset(text: string, offset: number): number {
  let clamped = Math.max(0, Math.min(text.length, Math.trunc(offset)));
  if (
    clamped > 0 &&
    clamped < text.length &&
    isLowSurrogate(text.charCodeAt(clamped)) &&
    isHighSurrogate(text.charCodeAt(clamped - 1))
  ) {
    clamped += 1;
  }
  return clamped;
}

function toCursorKey(target: SuperwhisperTarget | ComposerThreadTarget | string): string | null {
  if (typeof target === "string") {
    return target.startsWith("draft:") || target.startsWith("thread:") ? target : `draft:${target}`;
  }
  if ("kind" in target) {
    return target.kind === "question" ? null : getSuperwhisperTargetKey(target);
  }
  return `thread:${target.environmentId}:${target.threadId}`;
}

export function superwhisperCursorKeyForComposerTarget(target: ComposerThreadTarget): string {
  return typeof target === "string"
    ? `draft:${target}`
    : `thread:${target.environmentId}:${target.threadId}`;
}

/** Records the last user-placed cursor or selection for a chat composer. */
export function recordComposerCursor(
  target: SuperwhisperTarget | ComposerThreadTarget | string,
  text: string,
  selection: ComposerCursorSelection,
): void {
  if (suppressRecordingDepth > 0) return;
  const key = toCursorKey(target);
  if (key === null) return;
  if (text.length === 0) {
    clearComposerCursor(key);
    return;
  }
  const start = clampOffset(text, Math.min(selection.start, selection.end));
  const end = clampOffset(text, Math.max(selection.start, selection.end));
  const hash = hashPrompt(text);
  const existing = memory.get(key);
  if (
    existing &&
    existing.text === text &&
    existing.selection.start === start &&
    existing.selection.end === end &&
    existing.length === text.length &&
    existing.hash === hash
  ) {
    return;
  }
  const updatedAt = Date.now();
  const entry: RecordedComposerCursor = {
    selection: { start, end },
    text,
    length: text.length,
    hash,
    updatedAt,
  };
  memory.delete(key);
  memory.set(key, entry);
  while (memory.size > MAX_ENTRIES) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
  const persisted = readPersistedMap();
  persisted.delete(key);
  persisted.set(key, { start, end, length: text.length, hash, updatedAt });
  writePersistedMap(persisted);
}

export function clearComposerCursor(
  target: SuperwhisperTarget | ComposerThreadTarget | string,
): void {
  const key = toCursorKey(target);
  if (key === null) return;
  const hadMemory = memory.delete(key);
  const persisted = readPersistedMap();
  if (persisted.delete(key)) writePersistedMap(persisted);
  else if (!hadMemory) return;
}

/** Moves a draft's remembered cursor onto its promoted thread without losing the position. */
export function migrateComposerCursor(
  from: SuperwhisperTarget | ComposerThreadTarget | string,
  to: SuperwhisperTarget | ComposerThreadTarget | string,
): void {
  const fromKey = toCursorKey(from);
  const toKey = toCursorKey(to);
  if (fromKey === null || toKey === null || fromKey === toKey) return;
  const source = readSingleComposerCursor(fromKey);
  if (!source) return;
  const destination = readSingleComposerCursor(toKey);
  if (!destination || source.updatedAt > destination.updatedAt) {
    memory.delete(toKey);
    memory.set(toKey, source);
    const persisted = readPersistedMap();
    persisted.delete(fromKey);
    persisted.delete(toKey);
    persisted.set(toKey, {
      start: source.selection.start,
      end: source.selection.end,
      length: source.length,
      hash: source.hash,
      updatedAt: source.updatedAt,
    });
    writePersistedMap(persisted);
  } else {
    clearComposerCursor(fromKey);
  }
  memory.delete(fromKey);
}

function readSingleComposerCursor(key: string): RecordedComposerCursor | null {
  const inMemory = memory.get(key) ?? null;
  const stored = readPersistedMap().get(key) ?? null;
  if (!inMemory && !stored) return null;
  if (stored && (!inMemory || stored.updatedAt > inMemory.updatedAt)) {
    const hydrated: RecordedComposerCursor = {
      selection: { start: stored.start, end: stored.end },
      text: null,
      length: stored.length,
      hash: stored.hash,
      updatedAt: stored.updatedAt,
    };
    memory.delete(key);
    memory.set(key, hydrated);
    return hydrated;
  }
  return inMemory;
}

/** Reads the most recent cursor for a chat, checking its live target and optional pre-promotion key. */
export function readComposerCursor(
  target: SuperwhisperTarget | ComposerThreadTarget | string,
  fallbackTarget?: SuperwhisperTarget | ComposerThreadTarget | string,
): RecordedComposerCursor | null {
  const primaryKey = toCursorKey(target);
  const primary = primaryKey === null ? null : readSingleComposerCursor(primaryKey);
  const fallbackKey = fallbackTarget === undefined ? null : toCursorKey(fallbackTarget);
  if (fallbackKey === null || fallbackKey === primaryKey) return primary;
  const fallback = readSingleComposerCursor(fallbackKey);
  if (!primary) return fallback;
  if (!fallback) return primary;
  return fallback.updatedAt > primary.updatedAt ? fallback : primary;
}

export function resetComposerCursorsForTests(): void {
  memory.clear();
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage removal errors in restricted environments.
  }
}

/** Clears in-memory cursor cache only, simulating a fresh window reload against localStorage. */
export function rehydrateComposerCursorsForTests(): void {
  memory.clear();
}

// Where `position` in `before` lands in `text`, placed after anything inserted at it.
function mapPosition(before: string, text: string, position: number, suffixFirst: boolean): number {
  const shared = Math.min(before.length, text.length);
  const matchesFromEnd = (offset: number) =>
    before[before.length - 1 - offset] === text[text.length - 1 - offset];
  let prefix = 0;
  let suffix = 0;
  const scanSuffix = (limit: number) => {
    while (suffix < limit && matchesFromEnd(suffix)) suffix += 1;
    if (suffix > 0 && isLowSurrogate(before.charCodeAt(before.length - suffix))) suffix -= 1;
  };
  if (suffixFirst) scanSuffix(shared);
  while (prefix < shared - suffix && before[prefix] === text[prefix]) prefix += 1;
  if (prefix > 0 && isHighSurrogate(before.charCodeAt(prefix - 1))) prefix -= 1;
  if (!suffixFirst) scanSuffix(shared - prefix);
  if (position < prefix) return position;
  if (position >= before.length - suffix) return position + text.length - before.length;
  return text.length - suffix;
}

function snapOutsideInlineToken(text: string, offset: number): number {
  const tokens = collectComposerPromptInlineTokens(text, null);
  for (const token of tokens) {
    if (token.start < offset && offset < token.end) {
      return clampOffset(text, token.end);
    }
  }
  return offset;
}

function firstCodePoint(text: string): string {
  const code = text.codePointAt(0);
  return code === undefined ? "" : String.fromCodePoint(code);
}

function lastCodePoint(text: string): string {
  if (text.length === 0) return "";
  const lastIndex = text.length - 1;
  if (
    lastIndex > 0 &&
    isLowSurrogate(text.charCodeAt(lastIndex)) &&
    isHighSurrogate(text.charCodeAt(lastIndex - 1))
  ) {
    return text.slice(lastIndex - 1);
  }
  return text[lastIndex]!;
}

function isOpeningDelimiterBefore(left: string): boolean {
  if (/[([{\p{Ps}\p{Pi}]$/u.test(left)) return true;
  // A straight quote or backtick opens when preceded by start, whitespace, or an opening bracket.
  if (/(?:^|[\s([{\p{Ps}\p{Pi}])["'`]$/u.test(left)) return true;
  return false;
}

function isClosingDelimiterAfter(right: string): boolean {
  if (/^[.,!?;:)\]}।॥؟،؛۔\p{Pe}\p{Pf}]/u.test(right)) return true;
  // A straight quote or backtick closes when followed by end, whitespace, or closing punctuation.
  if (/^["'`](?:$|[\s.,!?;:)\]}।॥؟،؛۔\p{Pe}\p{Pf}])/u.test(right)) return true;
  return false;
}

function appendTranscriptFallback(
  written: string,
  transcript: string,
): SuperwhisperTranscriptInsertion {
  if (!written.trim()) {
    return {
      prompt: transcript,
      insertedRange: { start: 0, end: transcript.length },
      usedRecordedCursor: false,
    };
  }
  const trimmed = written.trimEnd();
  const prompt = `${trimmed}\n\n${transcript}`;
  return {
    prompt,
    insertedRange: { start: trimmed.length, end: prompt.length },
    usedRecordedCursor: false,
  };
}

/**
 * Inserts a Superwhisper transcript at the chat's last recorded cursor or selection.
 * Falls back to appending after a blank line when no matching cursor was recorded.
 */
export function insertSuperwhisperTranscript(
  written: string,
  transcript: string,
  recorded: RecordedComposerCursor | null,
): SuperwhisperTranscriptInsertion {
  if (!written.trim()) {
    return {
      prompt: transcript,
      insertedRange: { start: 0, end: transcript.length },
      usedRecordedCursor: recorded !== null,
    };
  }
  if (recorded === null) {
    return appendTranscriptFallback(written, transcript);
  }

  let start: number;
  let end: number;
  const exactMatch =
    recorded.text !== null
      ? recorded.text === written
      : recorded.length === written.length && recorded.hash === hashPrompt(written);

  if (exactMatch) {
    const rawStart = clampOffset(written, recorded.selection.start);
    const rawEnd = clampOffset(written, Math.max(rawStart, recorded.selection.end));
    // A select-all is usually left over from copying the draft, not a request to replace it.
    if (rawStart === 0 && rawEnd === written.length) {
      start = written.length;
      end = written.length;
    } else {
      start = rawStart;
      end = rawEnd;
    }
  } else if (recorded.text !== null) {
    const mapped = Math.max(
      mapPosition(recorded.text, written, recorded.selection.end, false),
      mapPosition(recorded.text, written, recorded.selection.end, true),
    );
    const safeOffset = snapOutsideInlineToken(written, clampOffset(written, mapped));
    start = safeOffset;
    end = safeOffset;
  } else {
    return appendTranscriptFallback(written, transcript);
  }

  const replacement = transcript.trim();
  const left = written.slice(0, start);
  const right = written.slice(end);
  const leftChar = lastCodePoint(left);
  const rightChar = firstCodePoint(right);
  const firstReplacementChar = firstCodePoint(replacement);
  const lastReplacementChar = lastCodePoint(replacement);

  const leftNeedsSpace =
    left.length > 0 &&
    !/\s$/u.test(left) &&
    !isOpeningDelimiterBefore(left) &&
    (right.length === 0 || /^\s/u.test(right) || isClosingDelimiterAfter(right)) &&
    !/^\s/u.test(replacement) &&
    !isClosingDelimiterAfter(replacement) &&
    !SPACELESS_SCRIPT.test(leftChar) &&
    !SPACELESS_SCRIPT.test(firstReplacementChar);

  const rightNeedsSpace =
    right.length > 0 &&
    !/^\s/u.test(right) &&
    !isClosingDelimiterAfter(right) &&
    (left.length === 0 || /\s$/u.test(left) || isOpeningDelimiterBefore(left)) &&
    !/\s$/u.test(replacement) &&
    !isOpeningDelimiterBefore(replacement) &&
    !SPACELESS_SCRIPT.test(rightChar) &&
    !SPACELESS_SCRIPT.test(lastReplacementChar);

  const insertion = `${leftNeedsSpace ? " " : ""}${replacement}${rightNeedsSpace ? " " : ""}`;
  const replaced = replaceTextRange(written, start, end, insertion);
  return {
    prompt: replaced.text,
    insertedRange: { start, end: start + insertion.length },
    usedRecordedCursor: true,
  };
}
