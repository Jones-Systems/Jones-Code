import { ERROR_DESK_SUMMARY_MAX_LENGTH } from "@t3tools/contracts/jones/errorDesk";
import { redactProviderFailureText } from "@t3tools/provider-core/server/failure";
import { graphemePrefix } from "@t3tools/shared/graphemes";

/**
 * Shortens a person's own description to text that is safe to keep. Links, addresses, file paths
 * and long tokens go; the words around them stay.
 */
export const redactSummary = (input: string): string => {
  const text = redactProviderFailureText(input)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/giu, "[link]")
    .replace(/[^\s@<>"'`(]+@[^\s@<>"'`)]+/gu, "[address]")
    // Quoted paths can hold spaces, so they go as a whole.
    .replace(/(["'`])(?:~|\.{1,2})?(?:[A-Za-z]:)?[\\/][^"'`]*\1/gu, "[path]")
    .replace(/(?<![\w/\\])(?:[A-Za-z]:\\|\\\\)[^\s"'`]+/gu, "[path]")
    .replace(/(?<![\w])(?:~|\.{1,2})?\/[^\s"'`/]+[^\s"'`]*/gu, "[path]")
    .replace(/(?<![\w])[\w.@-]+(?:[\\/][\w.@-]+)+/gu, "[path]")
    .replace(/\b[A-Za-z0-9_+=-]{24,}\b/gu, "[id]")
    .replace(/\s+/gu, " ")
    .trim();
  return text.length <= ERROR_DESK_SUMMARY_MAX_LENGTH
    ? text
    : `${graphemePrefix(text, ERROR_DESK_SUMMARY_MAX_LENGTH - 1)}…`;
};
