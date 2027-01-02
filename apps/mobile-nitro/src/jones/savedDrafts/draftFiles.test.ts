/* oxlint-disable t3code/no-mock-soup-in-tests -- The phone's native modules, file store and connection are replaced; both draft stores are real. */
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const disk = vi.hoisted(() => ({
  files: new Map<string, string>(),
  cache: new Map<string, string>(),
  backed: new Set<string>(),
  locked: false,
  copyFailed: false,
  sent: false,
  removed: [] as string[],
  /** What the saved drafts held when each file was deleted. */
  savedAtRemoval: [] as string[],
  beforeRead: Promise.resolve(),
  duringWrite: () => {},
  /** True for a full disk, or the one file that cannot be written. */
  full: false as boolean | string,
  ids: 0,
  /** The computers the saved connections list, or null while those cannot be read. */
  paired: ["env", "other"] as string[] | null,
}));
const onEnvironmentRemoved = vi.hoisted(
  () => [] as Array<(environmentId: string) => void | Promise<void>>,
);

const picker = vi.hoisted(() => ({ importAttachmentFiles: vi.fn() }));
vi.mock("app-t3uikit", () => ({
  T3UIKit: function T3UIKit() {
    return picker;
  },
}));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
// The simulated phone has no native list to draw a first frame on each relaunch.
vi.mock("../../platform/startupTrace.ts", () => ({ whenLaunchSettled: async () => {} }));
vi.mock("../../ui/uikit.ts", () => ({ showAlert: async () => {} }));
vi.mock("../../i18n/messages.ts", () => ({ m: String }));
vi.mock("../../connection/runtime.ts", async () => {
  const Atom = await import("effect/reactivity/Atom");
  const Layer = await import("effect/Layer");
  return { connectionAtomRuntime: Atom.runtime(Layer.empty) };
});
vi.mock("../../connection/environmentOwnedData.ts", () => ({
  clearWhenEnvironmentRemoved: (clear: (typeof onEnvironmentRemoved)[number]) =>
    void onEnvironmentRemoved.push(clear),
}));
vi.mock("../../connection/storage.ts", async () => {
  const Effect = await import("effect/Effect");
  return {
    readSavedComputers: () => disk.paired && new Set(disk.paired),
    OutboxPairings: Effect.succeed(Effect.succeed(new Map([["env", null]]))),
  };
});
vi.mock("../../platform/native.ts", () => ({
  randomUUID: () => `00000000-0000-4000-8000-${String((disk.ids += 1)).padStart(12, "0")}`,
  t3Platform: () => ({
    readCacheFile: async (name: string) => disk.cache.get(name),
    keepCacheFiles: async (paths: string[]) => {
      if (disk.copyFailed) throw new Error("Backup unavailable");
      for (const path of paths) disk.backed.add(path);
    },
    readDocumentFile: async (path: string) => {
      await disk.beforeRead;
      if (disk.locked) throw new Error("Locked");
      return disk.files.get(path);
    },
    writeDocumentFile: async (path: string, contents: string) => {
      if (disk.full === true || disk.full === path) throw new Error("The disk is full.");
      disk.duringWrite();
      disk.files.set(path, contents);
    },
    removeCacheFiles: async (path: string) => {
      disk.cache.delete(path);
      disk.backed.delete(path);
      disk.removed.push(path);
      disk.savedAtRemoval.push(disk.files.get("composer-drafts.json") ?? "");
    },
  }),
}));
let registry = AtomRegistry.make();
vi.mock("../../state/registry.ts", () => ({
  get appAtomRegistry() {
    return registry;
  },
}));
vi.mock("../../state/threadList.ts", () => ({ workspaceConnections: {} }));
vi.mock("../../state/vcs.ts", () => ({ gitEnvironment: {} }));
vi.mock("../../state/threads.ts", async () => {
  const Atom = await import("effect/reactivity/Atom");
  return {
    undeliveredThreadKeysAtom: Atom.make(new Set()),
    environmentThreadShells: {
      threadShellAtom: () => Atom.make(disk.sent ? { id: "thread" } : null),
    },
  };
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

const attachmentCache = await import("../../state/attachmentCache.ts");
const drafts = await import("../../state/composerDrafts.ts");
const attachments = await import("../../state/composerAttachments.ts");
const files = await import("./draftFiles.ts");
const comments = await import("../../state/reviewComments.ts");
const { sendKeptMessage } = await import("./sendKeptMessage.ts");
const draftEnvironmentRemoved = [...onEnvironmentRemoved];
let outbox: typeof import("../../state/threadOutbox.ts") | undefined;

/** Ends each launch's waiting save, which would otherwise write into the next test. */
const launched: Array<() => Promise<unknown>> = [];

function resetLaunchState() {
  attachments.resetComposerAttachmentsForTest();
  drafts.resetComposerDraftsForTest();
  files.resetDraftFilesForTest();
  comments.resetReviewCommentsForTest();
  attachmentCache.resetAttachmentCacheForTest();
  outbox?.resetThreadOutboxForTest();
  registry.dispose();
  registry = AtomRegistry.make();
}

/** The draft stores as a fresh launch of the app sees them, before the saved drafts are read. */
async function start() {
  resetLaunchState();
  launched.push(drafts.flushComposerDrafts);
  return { ...drafts, ...attachments, ...files, ...comments, sendKeptMessage };
}

async function loadOutbox() {
  outbox ??= await import("../../state/threadOutbox.ts");
  resetLaunchState();
  return outbox;
}

async function launch() {
  const app = await start();
  await app.waitForComposerDraftsLoaded();
  await app.waitForReviewCommentsLoaded();
  return app;
}

/** The phone after a draft was saved for each key. */
function save(drafts: Record<string, { text: string; attachments: ReturnType<typeof photo>[] }>) {
  disk.files.set("composer-drafts.json", JSON.stringify({ version: 1, drafts }));
}

beforeEach(async () => {
  await Promise.all(launched.splice(0).map((flush) => flush()));
  resetLaunchState();
  disk.files.clear();
  disk.cache.clear();
  disk.backed.clear();
  disk.locked = disk.copyFailed = disk.sent = false;
  disk.removed.length = 0;
  disk.savedAtRemoval.length = 0;
  disk.beforeRead = Promise.resolve();
  disk.duringWrite = () => {};
  disk.full = false;
  disk.paired = ["env", "other"];
});

it("shows a thread draft's photos again after the app was closed", async () => {
  const before = await launch();
  before.setComposerDraftText(key, "What is wrong here?");
  before.restoreDraftAttachments(key, environmentId, [photo("first"), photo("second")]);
  before.removeDraftAttachment(key, environmentId, "first");
  await before.flushComposerDrafts();

  const after = await launch();

  expect(after.readComposerDraft(key).text).toBe("What is wrong here?");
  expect(after.readDraftAttachments(key)).toMatchObject([photo("second")]);
});

it("keeps a photo saved on its own, and forgets it once it was removed", async () => {
  const before = await launch();
  before.restoreDraftAttachments(key, environmentId, [photo("only")]);
  await before.flushComposerDrafts();

  const after = await launch();
  expect(after.readDraftAttachments(key)).toMatchObject([photo("only")]);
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
  const savedWhileInterrupted = disk.files.get("composer-drafts.json")!;

  left();
  release();
  await before.flushComposerDrafts();
  expect((await launch()).readDraftAttachments(key)).toMatchObject([photo("next")]);

  disk.files.set("composer-drafts.json", savedWhileInterrupted);
  const interrupted = await launch();
  expect(interrupted.readComposerDraft(key).text).toBe("Look at this");
  expect(interrupted.readDraftAttachments(key)).toMatchObject([photo("sent"), photo("next")]);
});

it("keeps the saved photo when a photo and text are added before it was read", async () => {
  save({ [key]: { text: "Written yesterday", attachments: [photo("yesterday")] } });

  const app = await start();
  app.restoreDraftAttachments(key, environmentId, [photo("today")]);
  app.setComposerDraftText(key, "Written today");
  await app.waitForComposerDraftsLoaded();
  await app.flushComposerDrafts();

  const both = [photo("yesterday"), photo("today")];
  expect(app.readComposerDraft(key).text).toBe("Written today");
  expect(app.readDraftAttachments(key)).toMatchObject(both);
  expect((await launch()).readDraftAttachments(key)).toMatchObject(both);
});

it("has the photos as soon as the drafts count as read, so a moved thread takes them", async () => {
  save({
    "env:from": { text: "", attachments: [photo("source")] },
    "env:to": { text: "", attachments: [photo("destination")] },
  });
  const app = await start();
  const registry = (await import("../../state/registry.ts")).appAtomRegistry;
  const seen: string[][] = [];

  registry.subscribe(app.composerDraftsReadyAtom, (ready) => {
    if (ready) {
      seen.push(
        ["env:from", "env:to"].flatMap((draft) =>
          app.readDraftAttachments(draft).map(({ id }) => `${draft} ${id}`),
        ),
      );
    }
  });
  await app.waitForComposerDraftsLoaded();

  expect(seen).toEqual([["env:from source", "env:to destination"]]);
});

it("moves a photo to one other draft, also in the saved drafts", async () => {
  save({ "env:from": { text: "Look", attachments: [photo("source")] } });
  const app = await launch();

  app.moveComposerDraft("env:from", "other:to");
  app.moveDraftAttachments("env:from", "other:to", EnvironmentId.make("other"));
  await app.flushComposerDrafts();

  const after = await launch();
  expect(after.readDraftAttachments("env:from")).toEqual([]);
  expect(after.readDraftAttachments("other:to")).toMatchObject([photo("source")]);
  expect(after.readComposerDraft("other:to").text).toBe("Look");
});

it("restores the photos when the saved drafts can only be read later", async () => {
  save({ [key]: { text: "", attachments: [photo("only")] } });
  disk.beforeRead = Promise.reject(new Error("The phone is locked."));
  const app = await start();
  expect(await app.waitForComposerDraftsLoaded()).toBe(false);

  disk.beforeRead = Promise.resolve();
  expect(await app.waitForComposerDraftsLoaded()).toBe(true);

  expect(app.readDraftAttachments(key)).toMatchObject([photo("only")]);
});

it("deletes the photos of a queued message's edit that has no composer to return to", async () => {
  save({
    [key]: { text: "Unsent", attachments: [] },
    "env:thread~queued-edit~run": { text: "Edited", attachments: [photo("edit")] },
  });

  const app = await launch();

  expect(app.readDraftAttachments(key)).toEqual([]);
  await vi.waitFor(() => expect(disk.removed).toMatchObject([photo("edit").path]));
  expect(disk.savedAtRemoval[0]).toContain("Unsent");
  expect(disk.savedAtRemoval[0]).not.toContain("edit");
});

it("deletes a photo only once the saved drafts no longer name it", async () => {
  save({ [key]: { text: "", attachments: [photo("only")] } });
  const app = await launch();

  app.clearDraftAttachments(key, environmentId);

  await vi.waitFor(() => expect(disk.removed).toMatchObject([photo("only").path]));
  expect(disk.savedAtRemoval[0]).not.toContain("only");
});

it("keeps a photo the saved drafts still name when they cannot be saved", async () => {
  save({ [key]: { text: "Look", attachments: [photo("only")] } });
  const app = await launch();
  disk.full = true;

  app.clearDraftAttachments(key, environmentId);
  await app.flushComposerDrafts();
  await app.flushComposerDrafts();

  expect(disk.removed).toEqual([]);
  const savedWhileFull = disk.files.get("composer-drafts.json")!;

  disk.full = false;
  await app.flushComposerDrafts();
  await vi.waitFor(() => expect(disk.removed).toMatchObject([photo("only").path]));

  disk.files.set("composer-drafts.json", savedWhileFull);
  expect((await launch()).readDraftAttachments(key)).toMatchObject([photo("only")]);
});

it("saves a photo added while the disk was full once there is room, without another edit", async () => {
  const app = await launch();
  disk.full = true;
  app.restoreDraftAttachments(key, environmentId, [photo("new")]);
  await app.flushComposerDrafts();

  disk.full = false;
  await app.flushComposerDrafts();

  expect((await launch()).readDraftAttachments(key)).toMatchObject([photo("new")]);
});

it("does not delete a photo that another draft has taken", async () => {
  save({ "env:from": { text: "Look", attachments: [photo("shared")] } });
  const app = await launch();
  app.moveDraftAttachments("env:from", "other:to", EnvironmentId.make("other"));

  // The send that began before the move ends now, and lets go of what it sent.
  app.discardDraftFiles([photo("shared")]);
  await app.flushComposerDrafts();
  app.setComposerDraftText("other:to", "Look");
  await app.flushComposerDrafts();

  expect(disk.removed).toEqual([]);
  expect((await launch()).readDraftAttachments("other:to")).toMatchObject([photo("shared")]);
});

it("keeps a photo removed during a save that still names it until the next one", async () => {
  const app = await launch();
  app.restoreDraftAttachments(key, environmentId, [photo("only")]);
  disk.duringWrite = () => {
    disk.duringWrite = () => {};
    app.clearDraftAttachments(key, environmentId);
  };

  await app.flushComposerDrafts();

  await vi.waitFor(() => expect(disk.removed).toMatchObject([photo("only").path]));
  expect(disk.savedAtRemoval[0]).not.toContain("only");
});

it("does not delete a photo put back while the save without it runs", async () => {
  save({ [key]: { text: "Look", attachments: [photo("back")] } });
  const app = await launch();
  disk.duringWrite = () => {
    disk.duringWrite = () => {};
    app.restoreDraftAttachments(key, environmentId, [photo("back")]);
  };

  app.clearDraftAttachments(key, environmentId);
  await app.flushComposerDrafts();
  await app.flushComposerDrafts();

  expect(disk.removed).toEqual([]);
  expect((await launch()).readDraftAttachments(key)).toMatchObject([photo("back")]);
});

it("forgets the drafts of a removed computer also when they could not be read then", async () => {
  save({
    [key]: { text: "Old", attachments: [photo("old")] },
    "other:thread": { text: "Keep", attachments: [photo("kept")] },
  });
  disk.beforeRead = Promise.reject(new Error("The phone is locked."));
  const app = await start();
  await removeComputer();

  disk.beforeRead = Promise.resolve();
  await app.waitForComposerDraftsLoaded();
  await app.flushComposerDrafts();

  await vi.waitFor(() => expect(disk.removed).toMatchObject([photo("old").path]));
  const after = await launch();
  expect(after.readComposerDraft(key).text).toBe("");
  expect(after.readDraftAttachments(key)).toEqual([]);
  expect(after.readComposerDraft("other:thread").text).toBe("Keep");
  expect(after.readDraftAttachments("other:thread")).toMatchObject([photo("kept")]);
});

it("does not send files that moved to another computer while they uploaded", async () => {
  save({ "env:from": { text: "Look", attachments: [photo("moved"), photo("second")] } });
  const app = await launch();
  const sending = app.readDraftAttachments("env:from");
  expect(app.holdsDraftFiles("env:from", sending)).toBe(true);

  app.moveDraftAttachments("env:from", "other:to", EnvironmentId.make("other"));

  expect(app.holdsDraftFiles("env:from", sending)).toBe(false);
});

const look = {
  draftKey: key,
  text: "Look at this",
  attachments: [],
  draftAttachments: [photo("sent")],
};

/** The phone, closed while the server had not answered `look` yet. */
async function closeDuringSend() {
  const app = await launch();
  const sent: string[] = [];
  void app.sendKeptMessage(look, undefined, (id) => {
    sent.push(id);
    return new Promise<null>(() => {});
  });
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  await app.flushComposerDrafts();
  return sent[0];
}

it("still has a message and its photo when the app closes before the server answers", async () => {
  const id = await closeDuringSend();

  const app = await launch();
  expect(app.readComposerDraft(key).text).toBe("Look at this");
  expect(app.readDraftAttachments(key)).toMatchObject([photo("sent")]);

  // Sending it again is the same message to the server, which takes it once.
  const again = vi.fn(async (_id: string) => AsyncResult.success(null));
  const { answered } = await app.sendKeptMessage(
    look,
    app.readComposerDraft(key).unanswered,
    again,
  );
  expect(again).toHaveBeenCalledWith(id);
  app.clearComposerDraft(key);
  app.clearDraftAttachments(key, environmentId);
  answered();
  await app.flushComposerDrafts();
  expect((await launch()).readComposerDraft(key)).toEqual({ text: "", records: [] });
});

it("sends a draft that was changed as a new message", async () => {
  const id = await closeDuringSend();
  const app = await launch();
  const sent = vi.fn(async (_id: string) => null);
  const send = (message: typeof look) =>
    app.sendKeptMessage(message, app.readComposerDraft(key).unanswered, sent);

  (await send({ ...look, draftAttachments: [photo("other")] })).answered();
  app.setComposerDraftText(key, "");
  app.setComposerDraftText(key, look.text);
  (await send(look)).answered();

  expect(sent).toHaveBeenCalledTimes(2);
  expect(sent).not.toHaveBeenCalledWith(id);
});

it("sends under the same ID again unless the server refused the message", async () => {
  const app = await launch();
  const send = (error: unknown) =>
    app.sendKeptMessage(look, undefined, async () => AsyncResult.failure(Cause.fail(error)));

  const lost = await send(
    new EnvironmentRpcUnavailableError({ environmentId, message: "", outcomeUnknown: true }),
  );
  const refused = await send(
    new OrchestrationV2DispatchCommandError({
      commandId: CommandId.make("id"),
      commandType: "message.dispatch",
      message: "This thread is archived.",
      cause: new Error("archived"),
    }),
  );

  app.restoreComposerDraft(key, look.text, [], lost.unanswered);
  expect(app.readComposerDraft(key).unanswered).toBeDefined();
  expect(refused.unanswered).toBeUndefined();
});

it("does not send a message it could not save first", async () => {
  const app = await launch();
  const send = vi.fn(async (_id: string) => null);
  disk.full = true;

  const unsaved = await app.sendKeptMessage(look, undefined, send);

  expect(unsaved.saved).toBe(false);
  expect(send).not.toHaveBeenCalled();

  disk.full = false;
  const saved = await app.sendKeptMessage(look, unsaved.unanswered, send);

  expect(saved.saved).toBe(true);
  expect(send).toHaveBeenCalledWith(unsaved.unanswered?.id);
});

const thread = { environmentId, threadId: ThreadId.make("thread") };
const comment = {
  sectionId: "git:working-tree",
  sectionTitle: "Working tree",
  filePath: "src/main.ts",
  startIndex: 0,
  endIndex: 0,
  lines: [
    {
      change: "add" as const,
      oldLineNumber: null,
      newLineNumber: 7,
      oldPosition: 7,
      newPosition: 7,
      content: "const retryLimit = 4;",
    },
  ],
};

/** The phone with a saved review comment, which `send` puts in a message with "Look at this". */
async function withComment() {
  const app = await launch();
  app.addReviewComment(thread, comment, "Why four?");
  await vi.waitFor(() => expect(disk.files.get("review-comments.json")).toContain("Why four?"));
  const comments = app.prepareReviewComments(thread, look.text);
  const send = (answer: () => Promise<null>) =>
    app.sendKeptMessage(
      { ...look, text: comments.text, context: comments.context! },
      undefined,
      answer,
      comments.take,
    );
  return { app, comments, send };
}

/** How often the phone still has the comment, in the draft's text and beside it. */
async function commentsAfterRestart() {
  const app = await launch();
  await vi.waitFor(() => expect(app.readPendingReviewComments(thread).length).toBeLessThan(2));
  const inDraft = app
    .readComposerDraft(key)
    .records.filter((record) => JSON.stringify(record).includes("Why four?"));
  await app.flushReviewComments();
  return { inDraft: inDraft.length, beside: app.readPendingReviewComments(thread).length };
}

it("keeps a review comment while the message that takes it cannot be saved", async () => {
  const { send } = await withComment();
  disk.full = "composer-drafts.json";

  expect((await send(async () => null)).saved).toBe(false);

  expect(await commentsAfterRestart()).toEqual({ inDraft: 0, beside: 1 });
});

it("has a sent review comment once when only the message could be saved", async () => {
  const { send } = await withComment();
  disk.full = "review-comments.json";
  void send(() => new Promise<null>(() => {}));
  await vi.waitFor(() => expect(disk.files.get("composer-drafts.json")).toContain("Why four?"));

  expect(await commentsAfterRestart()).toEqual({ inDraft: 1, beside: 0 });
});

it("keeps a review comment a failed send gave back while it cannot be saved", async () => {
  const { app, comments, send } = await withComment();
  const { answered } = await send(async () => null);
  await app.flushReviewComments();
  disk.full = "review-comments.json";

  answered();
  app.restoreComposerDraft(key, look.text, []);
  comments.restore();
  await app.flushComposerDrafts();

  expect(await commentsAfterRestart()).toEqual({ inDraft: 1, beside: 0 });
});

/** Removes the computer; the app is closed before anything it saves later. */
async function removeComputer() {
  disk.paired = ["other"];
  await Promise.all(draftEnvironmentRemoved.map((clear) => clear("env")));
}

it("forgets a removed computer's text when the app closes right after", async () => {
  save({ [key]: { text: "Old", attachments: [] } });
  await launch();

  await removeComputer();

  expect(disk.files.get("composer-drafts.json")).not.toContain("Old");
});

it("forgets what a removed computer left when the app closed before it was cleared", async () => {
  const { app } = await withComment();
  app.setComposerDraftText(key, "Old");
  app.setComposerDraftText("other:thread", "Keep");
  app.restoreDraftAttachments(key, environmentId, [photo("old")]);
  await app.flushComposerDrafts();
  disk.paired = ["other"];

  const after = await launch();
  expect(after.readComposerDraft(key).text).toBe("");
  expect(after.readDraftAttachments(key)).toEqual([]);
  expect(after.readPendingReviewComments(thread)).toEqual([]);
  expect(after.readComposerDraft("other:thread").text).toBe("Keep");
  await vi.waitFor(() => expect(disk.removed).toMatchObject([photo("old").path]));
  expect(disk.files.get("composer-drafts.json")).not.toContain("Old");
  expect(disk.files.get("review-comments.json")).not.toContain("Why four?");
});

it("keeps every draft while the saved computers cannot be read", async () => {
  save({ [key]: { text: "Keep", attachments: [photo("kept")] } });
  disk.paired = null;

  const app = await launch();
  app.setComposerDraftText("other:thread", "Typed");
  await app.flushComposerDrafts();

  expect((await launch()).readComposerDraft(key).text).toBe("Keep");
  expect(disk.removed).toEqual([]);
});

it("does not take a photo that finishes importing after its computer was removed", async () => {
  const app = await launch();
  const copied = Promise.withResolvers<{ attachments: object[]; failedNames: string[] }>();
  picker.importAttachmentFiles.mockReturnValueOnce(copied.promise);
  const importing = app.addSharedAttachmentFiles({ key, environmentId, fileURLs: ["file://p"] });

  await removeComputer();
  // Paired again before the copy ends, so only the canceled import keeps the photo out.
  disk.paired = ["env", "other"];
  copied.resolve({ attachments: [photo("late")], failedNames: [] });
  await importing;

  expect(app.readDraftAttachments(key)).toEqual([]);
  await vi.waitFor(() => expect(disk.removed).toMatchObject([photo("late").path]));
});

it("does not keep what late work adds for a removed computer", async () => {
  const app = await launch();
  await removeComputer();

  // A recording that was still being saved, and a send that still waited for its answer.
  app.restoreDraftAttachments(key, environmentId, [photo("late")]);
  app.restoreComposerDraft(key, "Late", []);
  await app.flushComposerDrafts();

  expect(app.readDraftAttachments(key)).toEqual([]);
  expect(app.readComposerDraft(key).text).toBe("");
  await vi.waitFor(() => expect(disk.removed).toMatchObject([photo("late").path]));
  expect(disk.files.get("composer-drafts.json")).not.toContain("Late");
});

it("upgrades both v1 formats and preserves files, comments and send identity for Documents-aware rollback", async () => {
  await withComment();
  const name = "composer-drafts.json";
  const unanswered = { id: "original-message", content: "original" };
  const jones = { ...photo("jones"), thumbnailPath: "thumb.png" };
  const upstream = photo("upstream");
  const second = "env:second";
  disk.cache.set(
    name,
    JSON.stringify({
      version: 1,
      drafts: {
        [key]: { text: "", attachments: [jones], unanswered },
        "env:queued~queued-edit~run": { text: "Edited", attachments: [photo("edit")] },
        [second]: { text: "Keep this", files: { environmentId, attachments: [upstream] } },
      },
    }),
  );
  disk.cache.set("review-comments.json", disk.files.get("review-comments.json")!);
  disk.files.clear();
  disk.locked = true;
  const phone = await start();
  expect(await phone.waitForComposerDraftsLoaded()).toBe(false);
  phone.setComposerDraftText("other:thread", "Another computer");
  expect(await phone.flushComposerDrafts()).toBe(false);
  expect(disk.files.size).toBe(0);
  expect(disk.cache.size).toBe(2);
  disk.locked = false;
  expect(await phone.waitForReviewCommentsLoaded()).toBe(true);
  expect(await phone.flushComposerDrafts()).toBe(true);
  expect(disk.backed).toEqual(
    new Set([jones.path, jones.thumbnailPath, upstream.path, photo("edit").path]),
  );
  expect(disk.cache.size).toBe(0);
  disk.cache.clear();
  const document = JSON.parse(disk.files.get(name)!);
  expect(document.version).toBe(1);
  // Read the two independent v1 views, without using the merged decoder.
  for (const [draftKey, file] of [
    [key, jones],
    [second, upstream],
  ] as const) {
    expect(document.drafts[draftKey].attachments).toMatchObject([file]);
    expect(document.drafts[draftKey].files).toMatchObject({ environmentId, attachments: [file] });
  }
  expect(document.drafts[key].unanswered).toEqual(unanswered);
  const reopened = await launch();
  expect(reopened.readComposerDraft(key).unanswered).toEqual(unanswered);
  expect(reopened.readDraftAttachments(key)).toMatchObject([jones]);
  expect(reopened.readDraftAttachments(second)).toMatchObject([upstream]);
  expect(reopened.readComposerDraft("env:queued").text).toBe("Edited");
  expect(reopened.readDraftAttachments("env:queued")).toMatchObject([photo("edit")]);
  expect(reopened.readPendingReviewComments(thread)).toHaveLength(1);
  await removeComputer();
  expect(disk.backed.size).toBe(0);
  const removed = await launch();
  expect(removed.readDraftAttachments(key)).toEqual([]);
  expect(removed.readPendingReviewComments(thread)).toEqual([]);
  expect(removed.readComposerDraft("other:thread").text).toBe("Another computer");
});

it("refuses to replace the document until the original and thumbnail are durable", async () => {
  const phone = await launch();
  const attachment = { ...photo("new"), thumbnailPath: "new-thumb.png" };
  disk.copyFailed = true;
  phone.restoreDraftAttachments(key, environmentId, [attachment]);
  expect(await phone.flushComposerDrafts()).toBe(false);
  expect(disk.files.has("composer-drafts.json")).toBe(false);
  disk.copyFailed = false;
  expect(await phone.flushComposerDrafts()).toBe(true);
  expect(disk.backed).toEqual(new Set([attachment.path, attachment.thumbnailPath]));
  expect((await launch()).readDraftAttachments(key)).toMatchObject([attachment]);
});

function queuedChat(): import("../../state/threadOutbox.ts").QueuedNewChat {
  const messageId = MessageId.make("held");
  return {
    environmentId,
    threadId: ThreadId.make("thread"),
    messageId,
    commandId: CommandId.make("command"),
    text: "queued",
    attachments: [photo("queued")],
    title: "Test",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    projectId: ProjectId.make("project"),
    projectTitle: "Project",
    projectCwd: "/project",
    workspaceMode: "local",
    branch: null,
    startFromOrigin: false,
    createdAt: "2026-09-05T00:00:00.000Z",
  };
}
it("retries an unreadable outbox and a failed copy before publishing any queued work", async () => {
  const { threadOutboxAtom, startThreadOutbox, enqueueNewChat } = await loadOutbox();
  const { appAtomRegistry } = await import("../../state/registry.ts");
  const name = "thread-outbox.json";
  const chat = { ...queuedChat(), failure: "Awaiting retry" };
  const document = JSON.stringify({ chats: [chat] });
  disk.files.set(name, document);
  disk.locked = true;
  expect(await enqueueNewChat(queuedChat())).toBeNull();
  expect(disk.files.get(name)).toBe(document);
  disk.locked = false;
  disk.copyFailed = true;
  expect(await startThreadOutbox()).toBe(false);
  expect(appAtomRegistry.get(threadOutboxAtom)).toEqual([]);
  expect(disk.files.get(name)).toBe(document);
  disk.copyFailed = false;
  expect(await startThreadOutbox()).toBe(true);
  expect(disk.backed).toContain(photo("queued").path);
  expect(appAtomRegistry.get(threadOutboxAtom)).toEqual([chat]);
});

it("holds one confirmation, recognizes a lost send reply during deletion and keeps files until the write succeeds", async () => {
  const { threadOutboxAtom, holdQueuedChat, removeQueuedChat, queuedChatDelivery } =
    await loadOutbox();
  const { appAtomRegistry } = await import("../../state/registry.ts");
  const chat = queuedChat();
  const { messageId } = chat;
  appAtomRegistry.set(threadOutboxAtom, [chat]);
  const release = holdQueuedChat(messageId);
  expect(release).toBeTypeOf("function");
  expect(holdQueuedChat(messageId)).toBeNull();
  expect(queuedChatDelivery(chat)).toBe("unsent");
  disk.full = true;
  await expect(removeQueuedChat(chat)).rejects.toThrow("disk is full");
  expect(disk.removed).toEqual([]);
  expect(appAtomRegistry.get(threadOutboxAtom)).toEqual([chat]);
  disk.full = false;
  disk.duringWrite = () => {
    disk.sent = true;
  };
  expect(await removeQueuedChat(chat)).toBe("sent");
  release?.();
  expect(appAtomRegistry.get(threadOutboxAtom)).toEqual([]);
  expect(await removeQueuedChat(chat)).toBe("sent");
  expect(disk.removed).toMatchObject([photo("queued").path]);
});

it("keeps each photo's number after one is removed, the app is closed and a send fails", async () => {
  const numbers = (app: Awaited<ReturnType<typeof start>>) =>
    app.readDraftAttachments(key).map(({ id, pictureNumber }) => [id, pictureNumber]);
  const before = await launch();
  const notes = { ...photo("notes"), kind: "file" as const, name: "notes.txt" };
  before.restoreDraftAttachments(key, environmentId, [photo("a"), notes, photo("b"), photo("c")]);
  before.removeDraftAttachment(key, environmentId, "c");
  before.removeDraftAttachment(key, environmentId, "a");
  await before.flushComposerDrafts();

  const after = await launch();
  after.restoreDraftAttachments(key, environmentId, [photo("d")]);
  // Attachments that come back go in front.
  const sent = [
    ["d", 4],
    ["notes", undefined],
    ["b", 2],
  ];
  expect(numbers(after)).toEqual(sent);

  const taken = after.readDraftAttachments(key);
  after.takeDraftAttachments(key, environmentId, taken);
  after.clearComposerDraft(key);
  after.restoreDraftAttachments(key, environmentId, taken);
  expect(numbers(after)).toEqual(sent);

  after.clearDraftAttachments(key, environmentId);
  after.restoreDraftAttachments(key, environmentId, [photo("next")]);
  expect(numbers(after)).toEqual([["next", 1]]);
});
