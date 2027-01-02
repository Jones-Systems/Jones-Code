import { expect, it } from "vite-plus/test";

import {
  joinNumberedAttachments,
  lastPictureNumberOf,
  numberPictures,
  pictureNumbersNote,
  withLastPictureNumber,
} from "./pictureNumbers.ts";

interface Attachment {
  readonly id: string;
  readonly type: string;
  readonly mimeType: string;
  readonly pictureNumber?: number;
}

const picture = (id: string, pictureNumber?: number): Attachment => ({
  id,
  type: "image",
  mimeType: "image/png",
  ...(pictureNumber === undefined ? {} : { pictureNumber }),
});
const file = (id: string): Attachment => ({ id, type: "file", mimeType: "text/plain" });
const isPicture = ({ type }: Attachment) => type === "image";
const numbers = (attachments: ReadonlyArray<Attachment>) =>
  attachments.map(({ id, pictureNumber }) => [id, pictureNumber]);

it("numbers pictures in their order and skips files", () => {
  const result = numberPictures({
    attachments: [picture("a"), file("notes"), picture("b")],
    isPicture,
    held: [],
    last: 0,
  });
  expect(numbers(result.attachments)).toEqual([
    ["a", 1],
    ["notes", undefined],
    ["b", 2],
  ]);
  expect(result.last).toBe(2);
});

it("never gives a removed picture's number to another picture", () => {
  const held = [picture("a", 1), picture("c", 3)];
  const middleRemoved = numberPictures({
    attachments: [...held, picture("d")],
    isPicture,
    held,
    last: 3,
  });
  expect(numbers(middleRemoved.attachments)).toEqual([
    ["a", 1],
    ["c", 3],
    ["d", 4],
  ]);
  const lastRemoved = numberPictures({
    attachments: [picture("a", 1), picture("d")],
    isPicture,
    held: [picture("a", 1)],
    last: 3,
  });
  expect(numbers(lastRemoved.attachments)).toEqual([
    ["a", 1],
    ["d", 4],
  ]);
});

it("keeps the numbers of pictures that come back, unless the draft already used them", () => {
  const returned = [picture("a", 1), picture("c", 3)];
  expect(
    numbers(
      numberPictures({ attachments: returned, isPicture, held: [], last: 0, countFrom: 5 })
        .attachments,
    ),
  ).toEqual([
    ["a", 1],
    ["c", 3],
  ]);
  const held = [picture("new", 1)];
  const merged = numberPictures({ attachments: [...held, ...returned], isPicture, held, last: 1 });
  // 1 names the picture that is already here, so the returning one takes a fresh number.
  expect(numbers(merged.attachments)).toEqual([
    ["new", 1],
    ["a", 4],
    ["c", 3],
  ]);
});

it("returns the same attachments when every picture has its number", () => {
  const attachments = [picture("a", 1), file("notes")];
  expect(numberPictures({ attachments, isPicture, held: attachments, last: 1 }).attachments).toBe(
    attachments,
  );
});

it("sends the highest number used only when its picture was removed", () => {
  const attachments = [picture("a", 1)];
  expect(withLastPictureNumber(undefined, 1, attachments)).toBeUndefined();
  const context = withLastPictureNumber(undefined, 2, attachments);
  expect(context).toEqual({ version: 1, records: [], lastPictureNumber: 2 });
  expect(lastPictureNumberOf({ attachments, context })).toBe(2);
});

it("tells the agent the order of the picture data, and nothing for unnumbered messages", () => {
  const sendsImageData = ({ mimeType }: { mimeType: string }) => mimeType === "image/png";
  expect(
    pictureNumbersNote([picture("a", 1), file("notes"), picture("c", 3)], sendsImageData),
  ).toContain("Image data is in this order: picture 1, picture 3.");
  expect(pictureNumbersNote([picture("a"), file("notes")], sendsImageData)).toBeNull();
});

it("keeps each message's own numbers apart when several are delivered together", () => {
  const joined = joinNumberedAttachments([
    [picture("a", 1), picture("b", 2)],
    [file("notes")],
    [picture("c", 1)],
  ]);
  expect(numbers(joined.attachments).every(([, number]) => number === undefined)).toBe(true);
  expect(joined.notes).toEqual([
    "[Numbers the sender sees on this message's pictures: picture 1 is attachment a, picture 2 is attachment b.]",
    null,
    "[Numbers the sender sees on this message's pictures: picture 1 is attachment c.]",
  ]);
  const alone = [picture("a", 1)];
  expect(joinNumberedAttachments([alone])).toEqual({ attachments: alone, notes: [null] });
});
