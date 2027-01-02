import {
  beginAttachmentAddition,
  endAttachmentAddition,
  insertInAddedOrder,
} from "@t3tools/client-runtime/state/attachments";
import { startQueuedEditPictureNumbers } from "@t3tools/client-runtime/jones/picture-numbers";
import { expect, it } from "vite-plus/test";

import type { DraftComposerAttachment } from "../../lib/composerImages";
import { numberChangedDrafts, numberWaitingDrafts, sentDraftContext } from "./draftPictureNumbers";

interface Draft {
  readonly text: string;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly lastPictureNumber?: number | undefined;
}

const picture = (id: string): DraftComposerAttachment => ({
  id,
  type: "image",
  name: `${id}.png`,
  mimeType: "image/png",
  sizeBytes: 1,
  previewUri: `file:///${id}.png`,
  fileUri: `file:///${id}.png`,
});
const file = (id: string, name: string, mimeType: string): DraftComposerAttachment => ({
  id,
  type: "file",
  name,
  mimeType,
  sizeBytes: 1,
  fileUri: `file:///${name}`,
});

function makeDrafts(key = "thread") {
  let drafts: Record<string, Draft> = {};
  const update = (next: Partial<Draft>) => {
    const before = drafts[key] ?? { text: "", attachments: [] };
    drafts = numberChangedDrafts(drafts, { ...drafts, [key]: { ...before, ...next } });
  };
  return {
    update,
    add: (...added: DraftComposerAttachment[]) =>
      update({ attachments: [...(drafts[key]?.attachments ?? []), ...added] }),
    remove: (id: string) =>
      update({ attachments: drafts[key]!.attachments.filter((item) => item.id !== id) }),
    settle: () => void (drafts = numberWaitingDrafts(drafts)),
    draft: () => drafts[key]!,
    numbers: () =>
      drafts[key]!.attachments.map((item) => [
        item.id,
        "pictureNumber" in item ? item.pictureNumber : undefined,
      ]),
  };
}

it("numbers pictures only, including one the file picker gave as a file", () => {
  const app = makeDrafts();
  app.add(
    picture("a"),
    file("notes", "notes.txt", "text/plain"),
    file("scan", "scan.jpg", "image/jpeg"),
  );
  expect(app.numbers()).toEqual([
    ["a", 1],
    ["notes", undefined],
    ["scan", 2],
  ]);
});

it("leaves a gap for a removed picture and starts again once the box is empty", () => {
  const app = makeDrafts();
  app.update({ text: "Use screenshot 3" });
  app.add(picture("a"), picture("b"), picture("c"));
  app.remove("b");
  expect(app.numbers()).toEqual([
    ["a", 1],
    ["c", 3],
  ]);
  expect(sentDraftContext(app.draft())).toBeUndefined();
  app.remove("c");
  // The message says 3 was used, so editing it while queued never gives 3 to another picture.
  expect(sentDraftContext(app.draft())).toMatchObject({ lastPictureNumber: 3 });
  app.add(picture("d"));
  expect(app.numbers()).toEqual([
    ["a", 1],
    ["d", 4],
  ]);
  app.update({ text: "", attachments: [] });
  app.add(picture("e"));
  expect(app.numbers()).toEqual([["e", 1]]);
});

it("numbers a slow picture before the faster one added after it", () => {
  const app = makeDrafts();
  const slow = beginAttachmentAddition();
  const fast = beginAttachmentAddition();
  app.update({ attachments: insertInAddedOrder([], [picture("fast")], fast) });
  endAttachmentAddition(fast);
  app.update({ attachments: insertInAddedOrder(app.draft().attachments, [picture("slow")], slow) });
  endAttachmentAddition(slow);
  app.settle();
  expect(app.numbers()).toEqual([
    ["slow", 1],
    ["fast", 2],
  ]);
});

it("counts on from the pictures of the queued message being edited", () => {
  const app = makeDrafts("thread~edit");
  startQueuedEditPictureNumbers("thread~edit", 3);
  app.add(picture("new"));
  expect(app.numbers()).toEqual([["new", 4]]);
});
