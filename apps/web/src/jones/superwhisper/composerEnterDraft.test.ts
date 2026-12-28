import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { COMPOSER_CONTEXT_KINDS } from "@t3tools/contracts/composerContext";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { expect, it } from "vite-plus/test";
import { useComposerDraftStore } from "../../composerDraftStore";
import { readComposerEnterDraft } from "./composerEnterDraft";
import { fileFixture, localId } from "./superwhisperTestFixtures";

const ref = scopeThreadRef(localId, ThreadId.make("enter-draft-classification"));
const pr = "https://github.com/Jones-Systems/Jones-Code/pull/2258";
const issue = "https://github.com/Jones-Systems/Jones-Code/issues/1";
const fileMention = serializeComposerFileLink("src/notes.txt");
const chip = (kind: (typeof COMPOSER_CONTEXT_KINDS)[number]) =>
  formatInlineContextReference({ kind, contextId: `${kind}_enter`, label: "Context chip" });

it.each(COMPOSER_CONTEXT_KINDS)("classifies an inline %s chip", (kind) => {
  const result = readComposerEnterDraft(ref, chip(kind), false);
  expect(result.hasTextOrHeldSend).toBe(kind === "skill");
  expect(result.itemDraft !== null).toBe(kind !== "skill");
});

it.each([
  fileMention,
  serializeComposerFileLink("project notes/"),
  pr,
  `<${pr}>`,
  `[Release PR](${pr})`,
  issue,
  `[Issue](${issue})`,
  `${chip("thread")}; ${fileMention} | ${pr}, ${chip("response")}`,
])("treats %s as draft items", (prompt) => {
  expect(readComposerEnterDraft(ref, prompt, false)).toEqual({
    hasTextOrHeldSend: false,
    itemDraft: expect.objectContaining({ prompt }),
  });
});

it.each([
  "/review",
  "$review ",
  `${chip("thread")} /review`,
  `${pr} $review`,
  `Check ${fileMention}`,
  `Use [this PR](${pr})`,
  `\`${pr}\``,
  "https://example.test/requirements",
])("keeps %s as typed text", (prompt) => {
  expect(readComposerEnterDraft(ref, prompt, false)).toEqual({
    hasTextOrHeldSend: true,
    itemDraft: null,
  });
});

it("distinguishes an empty prompt, a non-inline attachment, and a held send", () => {
  const store = useComposerDraftStore.getState();
  expect(readComposerEnterDraft(ref, "  ", false)).toEqual({
    hasTextOrHeldSend: false,
    itemDraft: null,
  });
  store.addFiles(ref, [fileFixture("non-inline")], { appendReference: false });
  try {
    expect(readComposerEnterDraft(ref, "  ", false).itemDraft).not.toBeNull();
    expect(readComposerEnterDraft(ref, "  ", true)).toEqual({
      hasTextOrHeldSend: true,
      itemDraft: null,
    });
  } finally {
    store.clearComposerContent(ref);
  }
});
