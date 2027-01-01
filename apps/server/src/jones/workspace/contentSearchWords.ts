import type { ProjectSearchContentsInput } from "@t3tools/contracts/project";

// Jones: content-search word rules shared by the native search runtime and the git search probe,
// which cannot load the runtime. Upstream keeps them in WorkspaceSearchIndex.ts.

export const WORD_CHARACTER = /[\p{Letter}\p{Mark}\p{Number}_]/u;

export function codePointAt(line: string, index: number): string | undefined {
  const codePoint = line.codePointAt(index);
  return codePoint === undefined ? undefined : String.fromCodePoint(codePoint);
}

export function codePointBefore(line: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  const previousCodeUnit = line.charCodeAt(index - 1);
  const previousIndex =
    previousCodeUnit >= 0xdc00 && previousCodeUnit <= 0xdfff ? index - 2 : index - 1;
  return codePointAt(line, previousIndex);
}

// fff's grep filter grammar. A glob needs a wildcard plus a `/` or a lettered `{a,b}`, so
// `api/users` is text but `(?i)api/users` is a glob. A word that starts with `\` is always text.
function isGrepGlob(word: string): boolean {
  const braces = /\{(.*)\}/s.exec(word)?.[1] ?? "";
  return (
    /[*?[{]/.test(word) && (word.includes("/") || (braces.includes(",") && /[A-Za-z]/.test(braces)))
  );
}

export function isGrepFilterWord(word: string): boolean {
  if (word.startsWith("\\")) return false;
  if (word.startsWith("*")) return /^\*\.[^*?[{]+$/.test(word) || isGrepGlob(word);
  if (word.startsWith("!")) {
    const inner = word.slice(1);
    return (
      isGrepFilterWord(inner) || (Buffer.byteLength(inner) >= 3 && /[\p{L}\p{N}]/u.test(inner))
    );
  }
  if (word.startsWith("/")) return /[^/]/.test(word);
  return word.endsWith("/") || word.startsWith("type:") || isGrepGlob(word);
}

// The ends of "user.id" and "WHERE thread" need word boundaries just like a bare word. File filters
// around the text (`src/ WHERE thread *.sql`) stay apart for fff. Leave filters inside the text,
// escapes (such as \n) and unusual spacing to its query parser.
export function splitWholeWordQuery({
  wholeWord,
  useRegex,
  caseSensitive,
  query,
}: Omit<ProjectSearchContentsInput, "cwd">) {
  const words = query.split(" ");
  if (!wholeWord || useRegex || words.some((word) => word === "" || /[\s\u0085\\]/u.test(word))) {
    return undefined;
  }
  const isFilter = (word: string) => isPlainGrepFilterWord(word, words.length);
  // Plain search lowercases the query first, which makes TYPE:sql a filter.
  if (words.some((word) => isFilter(word) !== isFilter(word.toLowerCase()))) return undefined;
  const start = words.findIndex((word) => !isFilter(word));
  const end = words.findLastIndex((word) => !isFilter(word)) + 1;
  const textWords = words.slice(Math.max(0, start), end);
  const text = textWords.join(" ");
  if (
    textWords.some(isGrepFilterWord) ||
    !WORD_CHARACTER.test(codePointAt(text, 0) ?? "") ||
    !WORD_CHARACTER.test(codePointBefore(text, text.length) ?? "")
  ) {
    return undefined;
  }
  const filters = [...words.slice(0, start), ...words.slice(end)];
  return { text, filters: filters.map((word) => (caseSensitive ? word : word.toLowerCase())) };
}

export function canPrefilterWholeWord(input: Omit<ProjectSearchContentsInput, "cwd">) {
  return splitWholeWordQuery(input) !== undefined;
}

// Filter words as fff's plain mode reads them. Its regex mode also reads a brace glob without a `/`
// (`{a,b}`, `x{a,b}y`) as a filter, but plain mode searches it as text.
export function isPlainGrepFilterWord(word: string, wordCount: number): boolean {
  if (wordCount === 1 || !isGrepFilterWord(word)) return false;
  return !isGrepGlob(word) || word.includes("/") || /^(?:!|\*\.)/.test(word);
}

export function escapeRegExp(input: string): string {
  return input.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

// fff's plain search only folds ASCII, so accented letters need an explicit regex pattern.
// Only search words are checked; filter words (`src/`, `*.rs`, `type:rust`) are left to fff.
export function foldsCase(query: string): boolean {
  const words = [...query.matchAll(/\P{White_Space}+/gu)].map(([word]) => word);
  for (const word of words) {
    if (isPlainGrepFilterWord(word, words.length)) continue;
    for (const letter of word) {
      if (letter > "\x7f" && caseForms(letter).length > 1) return true;
    }
  }
  return false;
}

function caseForms(letter: string): ReadonlyArray<string> {
  const lower = letter.toLowerCase();
  const upper = letter.toUpperCase();
  if (upper === "Σ") return ["Σ", "σ", "ς"];
  if (lower === "ß") return ["ß", "ẞ"];
  const forms = [letter];
  if (lower !== letter) forms.push(lower);
  // Don't turn a literal letter into a different word (for example, ß into SS).
  if (upper !== letter && upper !== lower && upper.toLowerCase() === lower) forms.push(upper);
  return forms;
}

export function foldCaseForLiteralSearch(query: string): string {
  return Array.from(query, (letter) => {
    if (/[a-z]/i.test(letter)) return `[${letter.toLowerCase()}${letter.toUpperCase()}]`;
    const forms = caseForms(letter);
    return forms.length === 1 ? escapeRegExp(letter) : `(?:${forms.map(escapeRegExp).join("|")})`;
  }).join("");
}

// fff's Rust regex sees the `\r` of a CRLF line too; its `R` flag makes `^`, `$` and `.` treat
// CRLF as one line ending. Git's PCRE2 similarly needs `(*ANYCRLF)` before the pattern.
export const GIT_GREP_CRLF_REGEX_PREFIX = "(*ANYCRLF)(?m)";

function withGitGrepCrlfRegex(query: string): string {
  // PCRE2 only accepts start-of-pattern options at the start. A query that sets its own keeps it.
  return query.startsWith("(*") ? query : `${GIT_GREP_CRLF_REGEX_PREFIX}${query}`;
}

/**
 * What git grep is asked for a content search. The search worker asks and the server checks the
 * request before it runs git, so both take it from here.
 */
export function gitGrepQuery({
  query,
  caseSensitive,
  useRegex,
}: Pick<ProjectSearchContentsInput, "query" | "caseSensitive" | "useRegex">): {
  readonly pattern: string;
  readonly regexMode: boolean;
  readonly ignoreCase: boolean;
} {
  // Git hands a CRLF line to PCRE2 with its trailing `\r`, so `$` needs CRLF line endings.
  if (useRegex) {
    return { pattern: withGitGrepCrlfRegex(query), regexMode: true, ignoreCase: !caseSensitive };
  }
  // Git's -i follows the host locale. Use the ready index's explicit folds for accented literals.
  if (!caseSensitive && foldsCase(query)) {
    return { pattern: foldCaseForLiteralSearch(query), regexMode: true, ignoreCase: false };
  }
  return { pattern: query, regexMode: false, ignoreCase: !caseSensitive };
}
