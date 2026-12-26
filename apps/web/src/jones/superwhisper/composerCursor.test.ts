import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { DraftId } from "../../composerDraftStore";
import {
  clearComposerCursor,
  insertSuperwhisperTranscript,
  migrateComposerCursor,
  readComposerCursor,
  recordComposerCursor,
  rehydrateComposerCursorsForTests,
  resetComposerCursorsForTests,
} from "./composerCursor";
import { localId } from "./superwhisperTestFixtures";

const draftId = DraftId.make("cursor-draft");
const threadRef = scopeThreadRef(localId, ThreadId.make("cursor-thread"));

afterEach(() => {
  resetComposerCursorsForTests();
  vi.useRealTimers();
});

describe("insertSuperwhisperTranscript", () => {
  it("falls back to paragraph append when no cursor was recorded", () => {
    const result = insertSuperwhisperTranscript("Existing draft  ", "Spoken note.", null);
    expect(result).toEqual({
      prompt: "Existing draft\n\nSpoken note.",
      insertedRange: { start: 14, end: 28 },
      usedRecordedCursor: false,
    });
  });

  it("inserts at a recorded caret in the middle, start, end, and blank lines with natural spacing", () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly draft: string;
      readonly caret: number;
      readonly transcript: string;
      readonly expected: string;
    }> = [
      {
        name: "blank line between paragraphs",
        draft: "First paragraph.\n\nSecond paragraph.",
        caret: 17,
        transcript: "Middle thought.",
        expected: "First paragraph.\nMiddle thought.\nSecond paragraph.",
      },
      {
        name: "between two spaces",
        draft: "Please fix  and run tests.",
        caret: 11,
        transcript: "the login bug",
        expected: "Please fix the login bug and run tests.",
      },
      {
        name: "right after a word before a space",
        draft: "Please fix the bug.",
        caret: 10,
        transcript: "right away",
        expected: "Please fix right away the bug.",
      },
      {
        name: "right after a space before a word",
        draft: "Please fix the bug.",
        caret: 11,
        transcript: "the login issue.",
        expected: "Please fix the login issue. the bug.",
      },
      {
        name: "start of draft before existing text",
        draft: "Second sentence.",
        caret: 0,
        transcript: "First sentence.",
        expected: "First sentence. Second sentence.",
      },
      {
        name: "start of draft before a newline",
        draft: "\nSecond line.",
        caret: 0,
        transcript: "First line.",
        expected: "First line.\nSecond line.",
      },
      {
        name: "end of draft after a word",
        draft: "Can you check this",
        caret: 18,
        transcript: "in the login file?",
        expected: "Can you check this in the login file?",
      },
      {
        name: "end of draft after trailing space",
        draft: "Can you check this ",
        caret: 19,
        transcript: "in the login file?",
        expected: "Can you check this in the login file?",
      },
      {
        name: "end of draft after blank line",
        draft: "Context:\n\n",
        caret: 10,
        transcript: "Fix the bug.",
        expected: "Context:\n\nFix the bug.",
      },
      {
        name: "before an @file mention",
        draft: "Check @AGENTS.md please",
        caret: 6,
        transcript: "the rules in",
        expected: "Check the rules in @AGENTS.md please",
      },
      {
        name: "right after an @file mention",
        draft: "Check @AGENTS.md",
        caret: 16,
        transcript: "for guidance.",
        expected: "Check @AGENTS.md for guidance.",
      },
      {
        name: "inside empty parentheses",
        draft: "See () for details.",
        caret: 5,
        transcript: "the logs",
        expected: "See (the logs) for details.",
      },
      {
        name: "inside parentheses before a word",
        draft: "See (details) here.",
        caret: 5,
        transcript: "all",
        expected: "See (all details) here.",
      },
      {
        name: "before a comma",
        draft: "Hello, world.",
        caret: 5,
        transcript: "there",
        expected: "Hello there, world.",
      },
      {
        name: "before a quoted transcript",
        draft: "Please say",
        caret: 10,
        transcript: '"hello"',
        expected: 'Please say "hello"',
      },
      {
        name: "CJK text without adding spaces",
        draft: "確認してください",
        caret: 2,
        transcript: "すぐに",
        expected: "確認すぐにしてください",
      },
    ];

    for (const testCase of cases) {
      recordComposerCursor(threadRef, testCase.draft, {
        start: testCase.caret,
        end: testCase.caret,
      });
      const result = insertSuperwhisperTranscript(
        testCase.draft,
        testCase.transcript,
        readComposerCursor(threadRef),
      );
      expect(result.prompt, testCase.name).toBe(testCase.expected);
      expect(result.usedRecordedCursor, testCase.name).toBe(true);
      expect(
        result.prompt.slice(result.insertedRange.start, result.insertedRange.end).trim(),
        testCase.name,
      ).toBe(testCase.transcript.trim());
    }
  });

  it("replaces a partial selection while keeping a select-all draft intact", () => {
    const draft = "Please replace old text here.";
    recordComposerCursor(threadRef, draft, { start: 15, end: 23 });
    expect(insertSuperwhisperTranscript(draft, "new words", readComposerCursor(threadRef)).prompt).toBe(
      "Please replace new words here.",
    );

    // Selection that swallowed the trailing space still keeps words separated.
    recordComposerCursor(threadRef, draft, { start: 15, end: 24 });
    expect(insertSuperwhisperTranscript(draft, "new words", readComposerCursor(threadRef)).prompt).toBe(
      "Please replace new words here.",
    );

    // Select-all is treated like a leftover copy selection and keeps the existing draft.
    recordComposerCursor(threadRef, draft, { start: 0, end: draft.length });
    expect(insertSuperwhisperTranscript(draft, "Added note.", readComposerCursor(threadRef)).prompt).toBe(
      "Please replace old text here. Added note.",
    );
  });

  it("maps the recorded position across external edits without splitting inline tokens", () => {
    const original = "Check @AGENTS.md please";
    recordComposerCursor(threadRef, original, { start: 16, end: 16 });
    const shifted = "Urgent: Check @AGENTS.md please";
    const result = insertSuperwhisperTranscript(shifted, "right now", readComposerCursor(threadRef));
    expect(result.prompt).toBe("Urgent: Check @AGENTS.md right now please");

    // If an external edit replaced text around a token, snapping keeps @AGENTS.md intact.
    const beforeToken = "Look at @README.md now";
    recordComposerCursor(threadRef, beforeToken, { start: 12, end: 12 });
    const rewritten = "Look at @AGENTS.md now";
    const safe = insertSuperwhisperTranscript(rewritten, "carefully", readComposerCursor(threadRef));
    expect(safe.prompt).toContain("@AGENTS.md");
    expect(safe.prompt).toBe("Look at @AGENTS.md carefully now");
  });
});

describe("composer cursor persistence and lifecycle", () => {
  it("persists offsets across reloads without storing prompt text", () => {
    const secretDraft = "Top secret draft body.\n\nFooter.";
    recordComposerCursor(threadRef, secretDraft, { start: 23, end: 23 });
    const raw = localStorage.getItem("jones.superwhisper.composerCursor.v1");
    expect(raw).not.toBeNull();
    expect(raw).not.toContain("Top secret");
    expect(raw).not.toContain("Footer");

    rehydrateComposerCursorsForTests();
    const rehydrated = readComposerCursor(threadRef);
    expect(rehydrated?.text).toBeNull();
    expect(insertSuperwhisperTranscript(secretDraft, "Inserted.", rehydrated).prompt).toBe(
      "Top secret draft body.\nInserted.\nFooter.",
    );

    // If the draft changed after reload without a new cursor placement, fall back cleanly.
    expect(
      insertSuperwhisperTranscript("Different draft after reload", "Inserted.", rehydrated).prompt,
    ).toBe("Different draft after reload\n\nInserted.");
  });

  it("migrates a draft cursor on promotion and clears when emptied", () => {
    const draft = "Line one.\n\nLine two.";
    recordComposerCursor(draftId, draft, { start: 10, end: 10 });
    migrateComposerCursor(draftId, threadRef);
    expect(readComposerCursor(draftId)).toBeNull();
    expect(readComposerCursor(threadRef)?.selection).toEqual({ start: 10, end: 10 });

    recordComposerCursor(threadRef, "", { start: 0, end: 0 });
    expect(readComposerCursor(threadRef)).toBeNull();

    recordComposerCursor(threadRef, draft, { start: 4, end: 4 });
    clearComposerCursor(threadRef);
    expect(readComposerCursor(threadRef)).toBeNull();
  });

  it("reads a newer cursor written by another window via localStorage", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const draft = "Alpha beta gamma";
    recordComposerCursor(threadRef, draft, { start: 5, end: 5 });

    // Simulate a pop-out window writing a newer position into shared localStorage.
    vi.setSystemTime(2_000);
    const stored = JSON.parse(localStorage.getItem("jones.superwhisper.composerCursor.v1")!);
    const key = `thread:${threadRef.environmentId}:${threadRef.threadId}`;
    stored[key] = { ...stored[key], start: 10, end: 10, updatedAt: 2_000 };
    localStorage.setItem("jones.superwhisper.composerCursor.v1", JSON.stringify(stored));

    const result = insertSuperwhisperTranscript(draft, "delta", readComposerCursor(threadRef));
    expect(result.prompt).toBe("Alpha beta delta gamma");
  });
});
