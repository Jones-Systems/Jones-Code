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
export function isGrepGlob(word: string): boolean {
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

// The ends of user.id need word boundaries just like a bare word. Leave fff's filters
// and escapes (such as \n) to its query parser.
export function canPrefilterWholeWord({
  wholeWord,
  useRegex,
  query,
}: Pick<ProjectSearchContentsInput, "wholeWord" | "useRegex" | "query">): boolean {
  return (
    wholeWord &&
    !useRegex &&
    WORD_CHARACTER.test(codePointAt(query, 0) ?? "") &&
    WORD_CHARACTER.test(codePointBefore(query, query.length) ?? "") &&
    !/[\s\u0085\\]/u.test(query) &&
    !isGrepFilterWord(query)
  );
}
