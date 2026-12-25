/* oxlint-disable t3code/no-mock-soup-in-tests -- The phone's native modules, file store and connection are replaced; both draft stores are real. */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const disk = vi.hoisted(() => ({ files: new Map<string, string>(), removed: [] as string[] }));

vi.mock("app-t3uikit", () => ({ T3UIKit: vi.fn() }));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
vi.mock("../../ui/uikit.ts", () => ({ showAlert: async () => {} }));
vi.mock("../../i18n/messages.ts", () => ({ m: String }));
vi.mock("../../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../connection/environmentOwnedData.ts", () => ({
  clearWhenEnvironmentRemoved: () => {},
}));
vi.mock("../../platform/native.ts", () => ({
  randomUUID: () => "id",
  t3Platform: () => ({
    readCacheFile: async (path: string) => disk.files.get(path),
    writeCacheFile: async (path: string, contents: string) => {
      disk.files.set(path, contents);
    },
    removeCacheFiles: async (path: string) => {
      disk.removed.push(path);
    },
  }),
}));
vi.mock("../../state/registry.ts", async () => {
  const AtomRegistry = await import("effect/reactivity/AtomRegistry");
  return { appAtomRegistry: AtomRegistry.make() };
});
vi.mock("../../state/assets.ts", () => ({ assetEnvironment: {} }));
vi.mock("../../state/preferences.ts", () => ({ readPreferences: () => ({}) }));
vi.mock("../../state/environments.ts", async () => {
  const Atom = await import("effect/reactivity/Atom");
  return { environmentPresentations: { connectionPhaseAtom: () => Atom.make("disconnected") } };
});
vi.mock("../../state/server.ts", async () => {
  const Atom = await import("effect/reactivity/Atom");
  const Option = await import("effect/Option");
  return {
    environmentSession: {
      sessionStateAtom: () => Atom.make(null),
      preparedConnectionValueAtom: () => Atom.make(Option.none()),
    },
    readEnvironmentScope: () => true,
    serverEnvironment: { configValueAtom: () => Atom.make(null) },
    sessionHasScope: () => true,
  };
});
vi.mock("@t3tools/client-runtime/state/attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/attachments")>()),
  createAttachmentEnvironmentAtoms: () => ({}),
}));

const environmentId = EnvironmentId.make("env");
const key = "env:thread";
const photo = (id: string) => ({
  id,
  kind: "image" as const,
  path: `composer-attachments/${id}.png`,
  name: `${id}.png`,
  mimeType: "image/png",
  sizeBytes: 1,
  width: 1,
  height: 1,
  thumbnailPath: "",
});

/** The draft stores as a fresh launch of the app sees them. */
async function launch() {
  vi.resetModules();
  const drafts = await import("../../state/composerDrafts.ts");
  const attachments = await import("../../state/composerAttachments.ts");
  await drafts.waitForComposerDraftsLoaded();
  await attachments.restoreSavedDraftAttachments();
  return { ...drafts, ...attachments };
}

beforeEach(() => {
  disk.files.clear();
  disk.removed.length = 0;
});

it("shows a thread draft's photos again after the app was closed", async () => {
  const before = await launch();
  before.setComposerDraftText(key, "What is wrong here?");
  before.restoreDraftAttachments(key, environmentId, [photo("first"), photo("second")]);
  before.removeDraftAttachment(key, environmentId, "first");
  await before.flushComposerDrafts();

  const after = await launch();

  expect(after.readComposerDraft(key).text).toBe("What is wrong here?");
  expect(after.readDraftAttachments(key)).toEqual([photo("second")]);
});

it("keeps a photo saved on its own, and forgets it once it was removed", async () => {
  const before = await launch();
  before.restoreDraftAttachments(key, environmentId, [photo("only")]);
  await before.flushComposerDrafts();

  const after = await launch();
  expect(after.readDraftAttachments(key)).toEqual([photo("only")]);
  after.clearDraftAttachments(key, environmentId);
  await after.flushComposerDrafts();

  expect((await launch()).readDraftAttachments(key)).toEqual([]);
});

it("returns a message that never left with its photos, and not one that did", async () => {
  const before = await launch();
  before.restoreDraftAttachments(key, environmentId, [photo("sent")]);
  const release = before.takeDraftAttachments(key, environmentId, [photo("sent")]);
  const left = before.keepUnsentMessage(key, "Look at this", [], [photo("sent")]);
  before.restoreDraftAttachments(key, environmentId, [photo("next")]);
  await before.flushComposerDrafts();

  const interrupted = await launch();
  expect(interrupted.readComposerDraft(key).text).toBe("Look at this");
  expect(interrupted.readDraftAttachments(key)).toEqual([photo("sent"), photo("next")]);

  left();
  release();
  await before.flushComposerDrafts();
  expect((await launch()).readDraftAttachments(key)).toEqual([photo("next")]);
});

it("keeps the saved text and photos when a photo is added before they were read", async () => {
  const before = await launch();
  before.setComposerDraftText(key, "Written yesterday");
  before.restoreDraftAttachments(key, environmentId, [photo("yesterday")]);
  await before.flushComposerDrafts();

  vi.resetModules();
  const drafts = await import("../../state/composerDrafts.ts");
  const attachments = await import("../../state/composerAttachments.ts");
  attachments.restoreDraftAttachments(key, environmentId, [photo("today")]);
  await attachments.restoreSavedDraftAttachments();
  await drafts.flushComposerDrafts();

  expect(drafts.readComposerDraft(key).text).toBe("Written yesterday");
  expect((await launch()).readDraftAttachments(key)).toEqual([photo("yesterday"), photo("today")]);
});
