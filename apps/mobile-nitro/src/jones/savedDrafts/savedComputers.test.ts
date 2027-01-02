/* oxlint-disable t3code/no-mock-soup-in-tests -- Only the phone's file system and Keychain are replaced; the saved connections are real. */
import { EMPTY_CONNECTION_CATALOG_DOCUMENT, Persistence } from "@t3tools/client-runtime/platform";
import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const keychain = vi.hoisted(() => ({
  catalog: undefined as string | undefined,
  locked: false,
  files: new Map<string, string>(),
  removed: [] as string[],
}));

// The simulated phone has no native list to draw a first frame on each relaunch.
vi.mock("../../platform/startupTrace.ts", () => ({
  markStartupPhase: () => {},
  whenLaunchSettled: async () => {},
}));
let registry = AtomRegistry.make();
vi.mock("../../state/registry.ts", () => ({
  get appAtomRegistry() {
    return registry;
  },
}));
vi.mock("../../platform/native.ts", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000007",
  t3Platform: () => ({
    readCacheFile: async () => undefined,
    readDocumentFile: async (path: string) => keychain.files.get(path),
    writeDocumentFile: async (path: string, contents: string) => {
      keychain.files.set(path, contents);
    },
    keepCacheFiles: async () => {},
    removeCacheFiles: async (path: string) => {
      keychain.removed.push(path);
    },
    getSecureItem: () => {
      if (keychain.locked) throw new Error("The phone is locked.");
      return keychain.catalog;
    },
    setSecureItem: (_key: string, value: string) => {
      keychain.catalog = value;
    },
  }),
}));

const storage = await import("../../connection/storage.ts");
const attachmentCache = await import("../../state/attachmentCache.ts");
const drafts = await import("../../state/composerDrafts.ts");
const draftFiles = await import("./draftFiles.ts");
const reviews = await import("../../state/reviewComments.ts");

function restart() {
  storage.resetSavedCatalogForTest();
  drafts.resetComposerDraftsForTest();
  draftFiles.resetDraftFilesForTest();
  reviews.resetReviewCommentsForTest();
  attachmentCache.resetAttachmentCacheForTest();
  registry.dispose();
  registry = AtomRegistry.make();
}

const env = EnvironmentId.make("env");
const target = new BearerConnectionTarget({
  environmentId: env,
  label: "Mac",
  connectionId: "connection",
});

beforeEach(() => {
  restart();
  keychain.locked = false;
  keychain.files.clear();
  keychain.removed.length = 0;
  keychain.catalog = JSON.stringify({ ...EMPTY_CONNECTION_CATALOG_DOCUMENT, targets: [target] });
});

it("lists a computer until its removal is saved, also after a restart", async () => {
  expect(storage.readSavedComputers()).toEqual(new Set([env]));

  await Persistence.ConnectionRegistrationStore.pipe(
    Effect.flatMap((registrations) => registrations.remove(env)),
    Effect.provide(storage.layer),
    Effect.runPromise,
  );
  expect(storage.readSavedComputers()).toEqual(new Set());

  restart();
  expect(storage.readSavedComputers()).toEqual(new Set());
});

it("does not count an unreadable or missing list as a removal", async () => {
  keychain.locked = true;
  expect(storage.readSavedComputers()).toBeNull();
  keychain.locked = false;
  const { catalog } = keychain;
  keychain.catalog = undefined;
  expect(storage.readSavedComputers()).toBeNull();
  keychain.catalog = catalog;
  expect(storage.readSavedComputers()).toEqual(new Set([env]));
});

it("retains an unlisted computer through restart until Connect sign-out forgets it", async () => {
  keychain.catalog = JSON.stringify({
    ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
    targets: [],
    unlistedEnvironmentIds: [env],
  });
  expect(storage.readSavedComputers()).toEqual(new Set([env]));
  restart();
  expect(storage.readSavedComputers()).toEqual(new Set([env]));
  await Persistence.ConnectionRegistrationStore.pipe(
    Effect.flatMap((registrations) => registrations.forgetRemoved),
    Effect.provide(storage.layer),
    Effect.runPromise,
  );
  expect(storage.readSavedComputers()).toEqual(new Set());
  restart();
  expect(storage.readSavedComputers()).toEqual(new Set());
});

it("keeps A's draft, attachment and review when B saves while A is unlisted, then clears only A on sign-out", async () => {
  const other = new BearerConnectionTarget({
    environmentId: EnvironmentId.make("other"),
    label: "B",
    connectionId: "second",
  });
  const thread = { environmentId: env, threadId: ThreadId.make("thread") };
  const photo = {
    id: "photo",
    kind: "image",
    path: "composer-attachments/a.png",
    name: "a.png",
    mimeType: "image/png",
    sizeBytes: 1,
    width: 1,
    height: 1,
    thumbnailPath: "",
  };
  const launch = async () => {
    restart();
    expect(await drafts.waitForComposerDraftsLoaded()).toBe(true);
    expect(await reviews.waitForReviewCommentsLoaded()).toBe(true);
    return { ...drafts, ...reviews };
  };
  keychain.files.set(
    "composer-drafts.json",
    JSON.stringify({ version: 1, drafts: { "env:thread": { text: "A", attachments: [photo] } } }),
  );
  const initial = await launch();
  initial.addReviewComment(
    thread,
    {
      sectionId: "git:working-tree",
      sectionTitle: "Working tree",
      filePath: "main.ts",
      startIndex: 0,
      endIndex: 0,
      lines: [
        {
          change: "add",
          oldLineNumber: null,
          newLineNumber: 1,
          oldPosition: 1,
          newPosition: 1,
          content: "line",
        },
      ],
    },
    "Review on A",
  );
  expect(await initial.flushReviewComments()).toBe(true);
  keychain.catalog = JSON.stringify({
    ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
    targets: [other],
    unlistedEnvironmentIds: [env],
  });
  const offline = await launch();
  offline.setComposerDraftText("other:thread", "B");
  expect(await offline.flushComposerDrafts()).toBe(true);
  expect(keychain.removed).toEqual([]);
  keychain.catalog = JSON.stringify({
    ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
    targets: [target, other],
  });
  const returned = await launch();
  expect(returned.readComposerDraft("env:thread")).toMatchObject({
    text: "A",
    files: { attachments: [photo] },
  });
  expect(returned.readPendingReviewComments(thread)).toHaveLength(1);
  keychain.catalog = JSON.stringify({
    ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
    targets: [other],
    unlistedEnvironmentIds: [env],
  });
  await launch();
  await Persistence.ConnectionRegistrationStore.pipe(
    Effect.flatMap((registrations) => registrations.forgetRemoved),
    Effect.provide(storage.layer),
    Effect.runPromise,
  );
  const signedOut = await launch();
  expect(await signedOut.flushComposerDrafts()).toBe(true);
  expect(signedOut.readPendingReviewComments(thread)).toEqual([]);
  expect(signedOut.readComposerDraft("env:thread").text).toBe("");
  expect(signedOut.readComposerDraft("other:thread").text).toBe("B");
  expect(keychain.removed).toEqual([photo.path]);
});
