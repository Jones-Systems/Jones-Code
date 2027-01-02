import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { ChatImageAttachment } from "../chatAttachment.ts";
import { OrchestrationMessageContext } from "../composerContext.ts";

const image = {
  type: "image",
  id: "picture",
  name: "chart.png",
  mimeType: "image/png",
  sizeBytes: 4,
} as const;

it("reads pictures sent before they had numbers, and keeps a number that was sent", () => {
  const decode = Schema.decodeUnknownSync(ChatImageAttachment);
  expect(decode(image)).toEqual(image);
  expect(decode({ ...image, pictureNumber: 3 })).toEqual({ ...image, pictureNumber: 3 });
  expect(() => decode({ ...image, pictureNumber: 0 })).toThrow();
});

it("reads a message context with and without the highest number used", () => {
  const decode = Schema.decodeUnknownSync(OrchestrationMessageContext);
  const context = { version: 1, records: [] } as const;
  expect(decode(context)).toEqual(context);
  expect(decode({ ...context, lastPictureNumber: 3 })).toEqual({
    ...context,
    lastPictureNumber: 3,
  });
});
