import { expect, it } from "vite-plus/test";

import {
  insertInAddedOrder,
  beginAttachmentAddition,
  endAttachmentAddition,
} from "../state/attachments.ts";
import { numberDraftPictures, onWaitingPicturesReady } from "./pictureNumbers.ts";

it("numbers a picture that is ready first after the slower one added before it", () => {
  interface Picture {
    readonly id: string;
    readonly pictureNumber?: number;
  }
  let pictures: ReadonlyArray<Picture> = [];
  let last = 0;
  const renumber = (next: ReadonlyArray<Picture>) => {
    const result = numberDraftPictures({
      draftKey: "draft",
      attachments: next,
      isPicture: () => true,
      held: pictures,
      last,
    });
    pictures = result.attachments;
    last = result.last;
  };
  const stop = onWaitingPicturesReady(() => renumber(pictures));
  const slow = beginAttachmentAddition();
  const fast = beginAttachmentAddition();
  const add = (id: string, addition: typeof slow) => {
    renumber(insertInAddedOrder<Picture>(pictures, [{ id }], addition));
  };
  add("fast", fast);
  endAttachmentAddition(fast);
  expect(pictures).toEqual([{ id: "fast" }]);
  add("slow", slow);
  endAttachmentAddition(slow);
  stop();
  expect(pictures).toEqual([
    { id: "slow", pictureNumber: 1 },
    { id: "fast", pictureNumber: 2 },
  ]);
});
