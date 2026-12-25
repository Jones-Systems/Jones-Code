/* oxlint-disable t3code/no-mock-soup-in-tests -- The phone's native modules, file store and connection are replaced; both draft stores are real. */
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const disk = vi.hoisted(() => ({
  files: new Map<string, string>(),
  removed: [] as string[],
  /** What the saved drafts held when each file was deleted. */
  savedAtRemoval: [] as string[],
  beforeRead: Promise.resolve(),
  duringWrite: () => {},
  full: false,
  ids: 0,
}));
const onEnvironmentRemoved = vi.hoisted(
  () => [] as Array<(environmentId: string) => void | Promise<void>>,
);

vi.mock("app-t3uikit", () => ({ T3UIKit: vi.fn() }));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
vi.mock("../../ui/uikit.ts", () => ({ showAlert: async () => {} }));
vi.mock("../../i18n/messages.ts", () => ({ m: String }));
vi.mock("../../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("../../connection/environmentOwnedData.ts", () => ({
  clearWhenEnvironmentRemoved: (clear: (typeof onEnvironmentRemoved)[number]) =>
    void onEnvironmentRemoved.push(clear),
}));
vi.mock("../../platform/native.ts", () => ({
  randomUUID: () => `id-${(disk.ids += 1)}`,
  t3Platform: () => ({
    readCacheFile: async (path: string) => {
      await disk.beforeRead;
      return disk.files.get(path);
    },
    writeCacheFile: async (path: string, contents: string) => {
      if (disk.full) throw new Error("The disk is full.");
      disk.duringWrite();
      disk.files.set(path, contents);
    },
    removeCacheFiles: async (path: string) => {
      disk.removed.push(path);
      disk.savedAtRemoval.push(disk.files.get("composer-drafts.json") ?? "");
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

// The first import compiles everything, which would count against the first test's time limit.
await import("../../state/composerAttachments.ts");

/** Ends each launch's waiting save, which would otherwise write into the next test. */
const launched: Array<() => Promise<void>> = [];

/** The draft stores as a fresh launch of the app sees them, before the saved drafts are read. */
async function start() {
  vi.resetModules();
  onEnvironmentRemoved.length = 0;
  const drafts = await import("../../state/composerDrafts.ts");
  const attachments = await import("../../state/composerAttachments.ts");
  const files = await import("./draftFiles.ts");
  const { sendKeptMessage } = await import("./sendKeptMessage.ts");
  launched.push(drafts.flushComposerDrafts);
  return { ...drafts, ...attachments, ...files, sendKeptMessage };
}

async function launch() {
  const app = await start();
  await app.waitForComposerDraftsLoaded();
  return app;
}

/** The phone after a draft was saved for each key. */
function save(drafts: Record<string, { text: string; attachments: ReturnType<typeof photo>[] }>) {
  disk.files.set("composer-drafts.json", JSON.stringify({ version: 1, drafts }));
}

beforeEach(async () => {
  await Promise.all(launched.splice(0).map((flush) => flush()));
  disk.files.clear();
  disk.removed.length = 0;
  disk.savedAtRemoval.length = 0;
  disk.beforeRead = Promise.resolve();
  disk.duringWrite = () => {};
  disk.full = false;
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

it("keeps the saved photo when a photo and text are added before it was read", async () => {
  save({ [key]: { text: "Written yesterday", attachments: [photo("yesterday")] } });

  const app = await start();
  app.restoreDraftAttachments(key, environmentId, [photo("today")]);
  app.setComposerDraftText(key, "Written today");
  await app.waitForComposerDraftsLoaded();
  await app.flushComposerDrafts();

  const both = [photo("yesterday"), photo("today")];
  expect(app.readComposerDraft(key).text).toBe("Written today");
  expect(app.readDraftAttachments(key)).toEqual(both);
  expect((await launch()).readDraftAttachments(key)).toEqual(both);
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
  expect(after.readDraftAttachments("other:to")).toEqual([photo("source")]);
  expect(after.readComposerDraft("other:to").text).toBe("Look");
});

it("restores the photos when the saved drafts can only be read later", async () => {
  save({ [key]: { text: "", attachments: [photo("only")] } });
  disk.beforeRead = Promise.reject(new Error("The phone is locked."));
  const app = await start();
  expect(await app.waitForComposerDraftsLoaded()).toBe(false);

  disk.beforeRead = Promise.resolve();
  expect(await app.waitForComposerDraftsLoaded()).toBe(true);

  expect(app.readDraftAttachments(key)).toEqual([photo("only")]);
});

it("deletes the photos of a queued message's edit that has no composer to return to", async () => {
  save({
    [key]: { text: "Unsent", attachments: [] },
    "env:thread~queued-edit~run": { text: "Edited", attachments: [photo("edit")] },
  });

  const app = await launch();

  expect(app.readDraftAttachments(key)).toEqual([]);
  await vi.waitFor(() => expect(disk.removed).toEqual([photo("edit").path]));
  expect(disk.savedAtRemoval[0]).toContain("Unsent");
  expect(disk.savedAtRemoval[0]).not.toContain("edit");
});

it("deletes a photo only once the saved drafts no longer name it", async () => {
  save({ [key]: { text: "", attachments: [photo("only")] } });
  const app = await launch();

  app.clearDraftAttachments(key, environmentId);

  await vi.waitFor(() => expect(disk.removed).toEqual([photo("only").path]));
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
  expect((await launch()).readDraftAttachments(key)).toEqual([photo("only")]);

  disk.full = false;
  await app.flushComposerDrafts();
  await vi.waitFor(() => expect(disk.removed).toEqual([photo("only").path]));
});

it("saves a photo added while the disk was full once there is room, without another edit", async () => {
  const app = await launch();
  disk.full = true;
  app.restoreDraftAttachments(key, environmentId, [photo("new")]);
  await app.flushComposerDrafts();

  disk.full = false;
  await app.flushComposerDrafts();

  expect((await launch()).readDraftAttachments(key)).toEqual([photo("new")]);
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
  expect((await launch()).readDraftAttachments("other:to")).toEqual([photo("shared")]);
});

it("keeps a photo removed during a save that still names it until the next one", async () => {
  const app = await launch();
  app.restoreDraftAttachments(key, environmentId, [photo("only")]);
  disk.duringWrite = () => {
    disk.duringWrite = () => {};
    app.clearDraftAttachments(key, environmentId);
  };

  await app.flushComposerDrafts();

  await vi.waitFor(() => expect(disk.removed).toEqual([photo("only").path]));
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
  expect((await launch()).readDraftAttachments(key)).toEqual([photo("back")]);
});

it("forgets the drafts of a removed computer also when they could not be read then", async () => {
  save({
    [key]: { text: "Old", attachments: [photo("old")] },
    "other:thread": { text: "Keep", attachments: [photo("kept")] },
  });
  disk.beforeRead = Promise.reject(new Error("The phone is locked."));
  const app = await start();
  for (const clear of onEnvironmentRemoved) await clear("env");

  disk.beforeRead = Promise.resolve();
  await app.waitForComposerDraftsLoaded();
  await app.flushComposerDrafts();

  await vi.waitFor(() => expect(disk.removed).toEqual([photo("old").path]));
  const after = await launch();
  expect(after.readComposerDraft(key).text).toBe("");
  expect(after.readDraftAttachments(key)).toEqual([]);
  expect(after.readComposerDraft("other:thread").text).toBe("Keep");
  expect(after.readDraftAttachments("other:thread")).toEqual([photo("kept")]);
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
  expect(app.readDraftAttachments(key)).toEqual([photo("sent")]);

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
