import { collectComposerPromptInlineTokens } from "@t3tools/client-runtime/composer-editor/mentions";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { blankMarkdownCode, markdownLinkDestinationScanner } from "@t3tools/shared/markdownLinks";
import { pendingDraftWork } from "../../components/chat/pendingDraftWork";
import { countPreparingComposerImages } from "../../components/chat/preparingComposerImages";
import {
  composerDraftHasNonPromptContent,
  composerTargetKey,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";

export interface ComposerEnterDraft {
  readonly target: ComposerThreadTarget;
  readonly key: string;
  readonly prompt: string;
}

const isChangeOrIssue = (url: string) =>
  sourceControlClients.parseChangeRequestUrl(url) !== null ||
  sourceControlClients.parseIssueUrl(url) !== null;

function promptItems(prompt: string) {
  const outsideCode = blankMarkdownCode(prompt);
  // A file chip can still be at the end of the draft after its trailing space is deleted.
  const ranges = collectComposerPromptInlineTokens(`${prompt} `, null)
    .filter(
      (token) =>
        token.type !== "skill" &&
        (token.type !== "context-reference" || token.kind !== "skill") &&
        outsideCode[token.start] === prompt[token.start],
    )
    .map(({ start, end }) => ({ start, end }));
  if (!/https?:\/\//i.test(outsideCode)) return ranges;

  const destinationAt = markdownLinkDestinationScanner(outsideCode);
  for (const label of outsideCode.matchAll(/(?<!\\)\[(?:\\.|[^[\]\\\n])*\]\(/g)) {
    const destination = destinationAt(label.index + label[0].length - 1);
    if (
      destination &&
      isChangeOrIssue(outsideCode.slice(destination.hrefStart, destination.hrefEnd))
    ) {
      ranges.push({ start: label.index, end: destination.end });
    }
  }
  for (const match of outsideCode.matchAll(/https?:\/\/[^\s<>[\](){}"'`,]+/gi)) {
    const url = match[0].replace(/[.!?:;]+$/, "");
    if (isChangeOrIssue(url)) ranges.push({ start: match.index, end: match.index + url.length });
  }
  return ranges;
}

function classifyPrompt(prompt: string, draftHasItems: boolean): "words" | "items" | "empty" {
  if (!/\S/u.test(prompt)) return draftHasItems ? "items" : "empty";
  const items = promptItems(prompt);
  if (items.length === 0 && !draftHasItems) return "words";

  let remaining = "";
  let cursor = 0;
  for (const { start, end } of items.sort((a, b) => a.start - b.start)) {
    if (start > cursor) remaining += prompt.slice(cursor, start);
    cursor = Math.max(cursor, end);
  }
  remaining += prompt.slice(cursor);
  // List markers, punctuation between chips, and the old terminal-chip placeholder are separators.
  return /[^\s\p{P}|+<>\uFFFC]/u.test(remaining) ? "words" : "items";
}

export function readComposerEnterDraft(
  target: ComposerThreadTarget,
  prompt: string,
  sendHeld: boolean,
): { hasTextOrHeldSend: boolean; itemDraft: ComposerEnterDraft | null } {
  const key = composerTargetKey(target);
  if (sendHeld || pendingDraftWork.readingSkillText(key)) {
    return { hasTextOrHeldSend: true, itemDraft: null };
  }
  const draft = useComposerDraftStore.getState().getComposerDraft(target);
  const hasItems =
    composerDraftHasNonPromptContent(draft) ||
    countPreparingComposerImages(key) > 0 ||
    pendingDraftWork.has(key);
  const live = classifyPrompt(prompt, hasItems);
  const saved = draft && draft.prompt !== prompt ? classifyPrompt(draft.prompt, hasItems) : live;
  if (live === "words" || saved === "words") return { hasTextOrHeldSend: true, itemDraft: null };
  return {
    hasTextOrHeldSend: false,
    itemDraft: live === "items" || saved === "items" ? { target, key, prompt } : null,
  };
}
