import { describe, expect, it, afterEach, beforeEach, vi } from "vite-plus/test";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { remainingComposerAttachmentSlots } from "./attachmentCapacity";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  beginAttachmentAddition,
  endAttachmentAddition,
} from "@t3tools/client-runtime/state/attachments";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "../../composerDraftStore";
import { createMemoryStorage } from "../../lib/storage";

describe("stash attachment capacity", () => {
  it("reserves pending imports alongside files and images", () => {
    expect(remainingComposerAttachmentSlots(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 3, 2)).toBe(1);
  });
  it("never restores beyond a full or over-reserved draft", () => {
    expect(remainingComposerAttachmentSlots(PROVIDER_SEND_TURN_MAX_ATTACHMENTS, 0)).toBe(0);
    expect(remainingComposerAttachmentSlots(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1, 3)).toBe(0);
  });
});

describe("picture numbers", () => {
  const threadRef = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("numbered-pictures"),
  };
  const store = () => useComposerDraftStore.getState();
  const picture = (id: string, name = `${id}.png`): ComposerImageAttachment => ({
    type: "image",
    id,
    name,
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: `blob:${id}`,
    file: new File([id], name, { type: "image/png" }),
  });
  const document: ComposerFileAttachment = {
    type: "file",
    id: "notes",
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
    file: new File(["notes"], "notes.txt", { type: "text/plain" }),
  };
  const add = (...ids: string[]) =>
    store().addImages(
      threadRef,
      ids.map((id) => picture(id)),
    );
  const numbers = () =>
    store()
      .getComposerDraft(threadRef)
      ?.images.map(({ id, pictureNumber }) => [id, pictureNumber]);

  beforeEach(() => store().clearComposerContent(threadRef));
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("numbers pictures in the order they were added, past files and annotations", () => {
    add("a");
    store().addFiles(threadRef, [document]);
    store().addImages(threadRef, [picture("chip", "preview-annotation-1.png"), picture("b")]);
    add("c", "d");
    expect(numbers()).toEqual([
      ["a", 1],
      ["chip", undefined],
      ["b", 2],
      ["c", 3],
      ["d", 4],
    ]);
    expect(store().getComposerDraft(threadRef)?.files[0]).not.toHaveProperty("pictureNumber");
  });

  it("leaves a gap when a picture is removed and never hands out its number again", () => {
    add("a", "b", "c");
    store().removeImage(threadRef, "b");
    expect(numbers()).toEqual([
      ["a", 1],
      ["c", 3],
    ]);
    store().removeImage(threadRef, "c");
    add("d");
    expect(numbers()).toEqual([
      ["a", 1],
      ["d", 4],
    ]);
  });

  it("starts at 1 again once the box is empty, but not while text may name a picture", () => {
    add("a");
    store().removeImage(threadRef, "a");
    add("b");
    expect(numbers()).toEqual([["b", 1]]);

    store().setPrompt(threadRef, "Use screenshot 1");
    store().removeImage(threadRef, "b");
    add("c");
    expect(numbers()).toEqual([["c", 2]]);

    store().clearComposerContent(threadRef);
    add("d");
    expect(numbers()).toEqual([["d", 1]]);
  });

  it("waits to number a picture while one added before it is still being prepared", () => {
    const slow = beginAttachmentAddition();
    const fast = beginAttachmentAddition();
    store().addImages(threadRef, [picture("fast")], { addition: fast });
    endAttachmentAddition(fast);
    expect(numbers()).toEqual([["fast", undefined]]);
    store().addImages(threadRef, [picture("slow")], { addition: slow });
    endAttachmentAddition(slow);
    expect(numbers()).toEqual([
      ["slow", 1],
      ["fast", 2],
    ]);
  });

  it("gives pictures of a failed send their numbers back", () => {
    add("a", "b", "c");
    store().removeImage(threadRef, "b");
    const { images, lastPictureNumber } = store().getComposerDraft(threadRef)!;
    store().clearComposerContent(threadRef);
    store().addImages(threadRef, images);
    store().raiseLastPictureNumber(threadRef, lastPictureNumber);
    add("d");
    expect(numbers()).toEqual([
      ["a", 1],
      ["c", 3],
      ["d", 4],
    ]);
  });

  it("keeps numbers and gaps through a reload, and numbers a draft saved without them", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", new EventTarget());
    vi.useFakeTimers();
    const open = async () => {
      vi.resetModules();
      return (await import("../../composerDraftStore")).useComposerDraftStore.getState();
    };
    const saved = (id: string) => ({
      id,
      name: `${id}.png`,
      mimeType: "image/png",
      sizeBytes: 1,
      dataUrl: "data:image/png;base64,AA==",
    });
    const before = await open();
    before.setPrompt(threadRef, "Use screenshot 3");
    before.addImages(threadRef, [picture("a"), picture("b"), picture("c")]);
    await before.syncPersistedAttachments(threadRef, ["a", "b", "c"].map(saved));
    before.removeImage(threadRef, "b");
    before.removeImage(threadRef, "c");
    await vi.advanceTimersByTimeAsync(300);

    const after = await open();
    after.addImages(threadRef, [picture("d")]);
    expect(after.getComposerDraft(threadRef)?.images).toMatchObject([
      { id: "a", pictureNumber: 1 },
      { id: "d", pictureNumber: 4 },
    ]);

    // As an older version wrote it: no numbers anywhere.
    const state = JSON.parse((await storage.getItem(COMPOSER_DRAFT_STORAGE_KEY))!);
    const draft = state.state.draftsByThreadKey[scopedThreadKey(threadRef)];
    delete draft.lastPictureNumber;
    draft.attachments = [saved("x"), saved("y")];
    storage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(state));
    const upgraded = await open();
    expect(upgraded.getComposerDraft(threadRef)?.images).toMatchObject([
      { id: "x", pictureNumber: 1 },
      { id: "y", pictureNumber: 2 },
    ]);
  });
});
