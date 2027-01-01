/* oxlint-disable t3code/no-mock-soup-in-tests -- Only the phone's file store and atom registry are replaced; the draft stores are real. */
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReviewCommentTarget } from "@t3tools/shared/reviewCommentFormat";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const disk = vi.hoisted(() => ({ files: new Map<string, string>(), locked: false, uuid: 0 }));

vi.mock("app-t3voice", () => ({
  T3Voice: class {
    preferredLocales() {
      return ["en"];
    }
  },
}));
vi.mock("nitro-ui-renderer", () => ({ Appearance: { setColorScheme: vi.fn() } }));
vi.mock("../../state/connectionTraces.ts", () => ({
  applyLoadedConnectionTraces: vi.fn(),
  setConnectionTracesEnabled: vi.fn(),
}));
vi.mock("../../i18n/messages.ts", () => ({ applyLanguage: vi.fn(), m: String }));
vi.mock("../../ui/uikit.ts", () => ({ showAlert: async () => {} }));
vi.mock("../../connection/environmentOwnedData.ts", () => ({
  clearWhenEnvironmentRemoved: () => {},
}));
vi.mock("../../connection/storage.ts", () => ({ readSavedComputers: () => null }));
vi.mock("../../platform/native.ts", () => ({
  randomUUID: () => `00000000-0000-4000-8000-${String(++disk.uuid).padStart(12, "0")}`,
  t3Platform: () => ({
    readCacheFile: async () => undefined,
    keepCacheFiles: async () => {},
    readDocumentFile: async (path: string) => {
      if (disk.locked) throw new Error("The phone has not been unlocked since it restarted.");
      return disk.files.get(path);
    },
    writeDocumentFile: async (path: string, contents: string) => {
      disk.files.set(path, contents);
    },
    removeCacheFiles: async () => {},
  }),
}));
vi.mock("../../state/registry.ts", async () => {
  const AtomRegistry = await import("effect/reactivity/AtomRegistry");
  return { appAtomRegistry: AtomRegistry.make() };
});

// The first import compiles everything, which would count against the first test's time limit.
await import("../../state/composerDrafts.ts");

beforeEach(() => {
  vi.resetModules();
  disk.files.clear();
  disk.locked = false;
});

it("keeps the saved drafts when an edit follows a read that failed", async () => {
  disk.files.set(
    "composer-drafts.json",
    JSON.stringify({ version: 1, drafts: { "env:kept": { text: "Written last night" } } }),
  );
  disk.locked = true;
  const drafts = await import("../../state/composerDrafts.ts");
  await drafts.waitForComposerDraftsLoaded();
  disk.locked = false;

  drafts.setComposerDraftText("env:other", "Written now");
  await drafts.flushComposerDrafts();

  expect(drafts.readComposerDraft("env:kept").text).toBe("Written last night");
  expect(JSON.parse(disk.files.get("composer-drafts.json")!).drafts).toEqual({
    "env:kept": { text: "Written last night" },
    "env:other": { text: "Written now" },
  });
});

it("writes nothing over the saved drafts while they still cannot be read", async () => {
  const saved = JSON.stringify({ version: 1, drafts: { "env:kept": { text: "Last night" } } });
  disk.files.set("composer-drafts.json", saved);
  disk.locked = true;
  const drafts = await import("../../state/composerDrafts.ts");

  drafts.setComposerDraftText("env:other", "Written now");
  await drafts.flushComposerDrafts();

  expect(disk.files.get("composer-drafts.json")).toBe(saved);
  expect(drafts.readComposerDraft("env:other").text).toBe("Written now");
});

it("keeps the saved review comments when a new one follows a read that failed", async () => {
  const target = (filePath: string): ReviewCommentTarget => ({
    sectionId: "git:working-tree",
    sectionTitle: "Working tree",
    filePath,
    startIndex: 0,
    endIndex: 0,
    lines: [
      {
        change: "add",
        oldLineNumber: null,
        newLineNumber: 7,
        oldPosition: 7,
        newPosition: 7,
        content: "const retryLimit = 4;",
      },
    ],
  });
  const ref = (threadId: string) => ({
    environmentId: EnvironmentId.make("env"),
    threadId: ThreadId.make(threadId),
  });
  const before = await import("../../state/reviewComments.ts");
  before.addReviewComment(ref("kept"), target("src/kept.ts"), "Written last night");
  await vi.waitFor(() => expect(disk.files.has("review-comments.json")).toBe(true));

  vi.resetModules();
  disk.locked = true;
  const comments = await import("../../state/reviewComments.ts");
  await comments.waitForReviewCommentsLoaded();
  disk.locked = false;
  comments.addReviewComment(ref("other"), target("src/other.ts"), "Written now");

  await vi.waitFor(() => expect(disk.files.get("review-comments.json")).toContain("src/other.ts"));
  expect(disk.files.get("review-comments.json")).toContain("src/kept.ts");
  expect(comments.readPendingReviewComments(ref("kept"))).toHaveLength(1);
});

it("retries locked preferences before saving and applies only the edited fields over the recovered file", async () => {
  const saved = JSON.stringify({ theme: "dark", resizeImageAttachments: true });
  disk.files.set("preferences.json", saved);
  disk.locked = true;
  const preferences = await import("../../state/preferences.ts");
  await preferences.loadPreferences();
  await preferences.savePreferences({ resizeImageAttachments: false });
  expect(disk.files.get("preferences.json")).toBe(saved);
  disk.locked = false;
  await preferences.savePreferences({ streamingHapticsEnabled: true });
  expect(JSON.parse(disk.files.get("preferences.json")!)).toMatchObject({
    theme: "dark",
    resizeImageAttachments: false,
    streamingHapticsEnabled: true,
  });
});
