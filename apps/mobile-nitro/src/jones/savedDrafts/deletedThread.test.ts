/* oxlint-disable t3code/no-mock-soup-in-tests -- The phone's native modules, file store and connection are replaced; both draft stores and the upload list are real. */
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const disk = vi.hoisted(() => ({ files: new Map<string, string>(), removed: [] as string[] }));
const uploaded = vi.hoisted(() => [] as string[]);
/** What the phone knows of the thread's computer. */
const computer = {
  phase: Atom.make("offline").pipe(Atom.keepAlive),
  /** The threads its server still has; undefined while there is no answer. */
  threads: Atom.make<ReadonlyArray<string> | undefined>(undefined).pipe(Atom.keepAlive),
  removedAt: Atom.make<ReadonlyMap<string, number>>(new Map()).pipe(Atom.keepAlive),
  undelivered: Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive),
};

vi.mock("app-t3uikit", () => ({ T3UIKit: vi.fn() }));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
// The simulated phone has no native list to draw a first frame on each relaunch.
vi.mock("../../platform/startupTrace.ts", () => ({ whenLaunchSettled: async () => {} }));
vi.mock("../../ui/uikit.ts", () => ({ showAlert: async () => {} }));
vi.mock("../../i18n/messages.ts", () => ({ m: String }));
vi.mock("../../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../connection/environmentOwnedData.ts", () => ({
  clearWhenEnvironmentRemoved: () => {},
}));
vi.mock("../../platform/native.ts", () => ({
  randomUUID: () => "id",
  t3Platform: () => ({
    readCacheFile: async () => undefined,
    keepCacheFiles: async () => {},
    readDocumentFile: async (path: string) => disk.files.get(path),
    writeDocumentFile: async (path: string, contents: string) => {
      disk.files.set(path, contents);
    },
    removeCacheFiles: async (path: string) => {
      disk.removed.push(path);
    },
  }),
}));
// Each launch has its own, so an earlier one no longer follows the computer.
let registry = AtomRegistry.make();
vi.mock("../../state/registry.ts", () => ({
  get appAtomRegistry() {
    return registry;
  },
}));
vi.mock("../../state/assets.ts", () => ({ assetEnvironment: {} }));
vi.mock("../../state/preferences.ts", () => ({ readPreferences: () => ({}) }));
vi.mock("../../state/environments.ts", () => ({
  environmentPresentations: { connectionPhaseAtom: () => computer.phase },
  environmentShell: {
    stateValueAtom: () => Atom.map(computer.removedAt, (removedAt) => ({ removedAt })),
  },
}));
vi.mock("../../state/orchestration.ts", () => ({
  orchestrationEnvironment: {
    threadLinkMetadata: ({ input }: { input: { threadIds: ReadonlyArray<string> } }) =>
      Atom.map(computer.threads, (threads) =>
        threads === undefined
          ? AsyncResult.initial(true)
          : AsyncResult.success(
              Object.fromEntries(
                input.threadIds.flatMap((id) => (threads.includes(id) ? [[id, {}]] : [])),
              ),
            ),
      ),
  },
}));
vi.mock("../../state/threads.ts", () => ({
  environmentThreadShells: { threadShellAtom: () => Atom.make(null) },
  undeliveredThreadKeysAtom: computer.undelivered,
}));
vi.mock("../../state/threadOutbox.ts", () => ({ startThreadOutbox: async () => true }));
vi.mock("../../state/server.ts", () => ({
  environmentSession: {
    sessionStateAtom: () => Atom.make(null),
    preparedConnectionValueAtom: () => Atom.make(Option.some({ httpBaseUrl: "http://computer" })),
  },
  readEnvironmentScope: () => true,
  serverEnvironment: {
    configValueAtom: () => Atom.make({ environment: { capabilities: {} } }),
  },
  sessionHasScope: () => true,
}));
vi.mock("@t3tools/client-runtime/state/attachments", async (importOriginal) => {
  const Effect = await import("effect/Effect");
  return {
    ...(await importOriginal<typeof import("@t3tools/client-runtime/state/attachments")>()),
    createAttachmentEnvironmentAtoms: () => ({}),
    runAttachmentUploadCycle: ({ upload }: { upload: { name: string } }) =>
      Effect.sync(() => {
        uploaded.push(upload.name);
        return { status: "uploaded", attachmentId: `uploaded-${upload.name}` };
      }),
  };
});

const environmentId = EnvironmentId.make("env");
const key = "env:thread";
const photo = {
  id: "photo",
  kind: "image" as const,
  path: "composer-attachments/photo.png",
  name: "photo.png",
  mimeType: "image/png",
  sizeBytes: 1,
  width: 1,
  height: 1,
  thumbnailPath: "composer-attachments/photo-small.png",
};

const attachmentCache = await import("../../state/attachmentCache.ts");
const drafts = await import("../../state/composerDrafts.ts");
const attachments = await import("../../state/composerAttachments.ts");
const draftFiles = await import("./draftFiles.ts");
const { dropDeletedThreadDrafts, resetDeletedThreadDraftsForTest } =
  await import("./deletedThreadDrafts.ts");

/** The app as a fresh launch sees it, before its computer answers. */
async function launch() {
  resetDeletedThreadDraftsForTest();
  attachments.resetComposerAttachmentsForTest();
  drafts.resetComposerDraftsForTest();
  draftFiles.resetDraftFilesForTest();
  attachmentCache.resetAttachmentCacheForTest();
  registry.dispose();
  registry = AtomRegistry.make();
  await drafts.waitForComposerDraftsLoaded();
  await dropDeletedThreadDrafts();
  return {
    ...drafts,
    ...attachments,
    connect: () => registry.set(computer.phase, "connected"),
    answer: (threads: ReadonlyArray<string>) => registry.set(computer.threads, threads),
    saved: async () => {
      await drafts.flushComposerDrafts();
      return disk.files.get("composer-drafts.json") ?? "";
    },
  };
}

function launchWithSavedDraft() {
  const draft = { text: "What is wrong here?", attachments: [photo] };
  disk.files.set("composer-drafts.json", JSON.stringify({ version: 1, drafts: { [key]: draft } }));
  return launch();
}

beforeEach(() => {
  disk.files.clear();
  disk.removed.length = 0;
  uploaded.length = 0;
});

it("removes a deleted thread's draft from the phone without uploading its files again", async () => {
  const app = await launchWithSavedDraft();
  app.connect();
  expect(app.readDraftAttachments(key)).toMatchObject([photo]);

  app.answer(["another-thread"]);

  expect(app.readDraftAttachments(key)).toEqual([]);
  expect(app.readComposerDraft(key).text).toBe("");
  expect(await app.saved()).not.toContain("photo");
  expect(disk.removed).toEqual([photo.path, photo.thumbnailPath]);
  expect(uploaded).toEqual([]);
});

it("uploads a restored draft's files once its thread is known to exist", async () => {
  const app = await launchWithSavedDraft();
  app.connect();

  app.answer(["thread"]);

  await vi.waitFor(() => expect(uploaded).toEqual(["photo.png"]));
  expect(app.readDraftAttachments(key)).toMatchObject([photo]);
  expect(app.readComposerDraft(key).text).toBe("What is wrong here?");
  expect(disk.removed).toEqual([]);
});

it("drops the draft of a thread deleted while the app runs, and keeps an archived one's", async () => {
  const app = await launch();
  app.connect();
  app.answer(["thread"]);
  app.restoreDraftAttachments(key, environmentId, [photo]);

  registry.set(computer.removedAt, new Map([[ThreadId.make("thread"), 1]]));
  expect(app.readDraftAttachments(key)).toMatchObject([photo]);

  app.answer([]);
  expect(app.readDraftAttachments(key)).toEqual([]);
  await vi.waitFor(() => expect(disk.removed).toContain(photo.path));
});

it("keeps what was added to a chat that has not reached its computer yet", async () => {
  const app = await launchWithSavedDraft();
  registry.set(computer.undelivered, new Set([key]));
  app.connect();

  app.answer([]);

  expect(app.readDraftAttachments(key)).toMatchObject([photo]);
  expect(app.readComposerDraft(key).text).toBe("What is wrong here?");
});
