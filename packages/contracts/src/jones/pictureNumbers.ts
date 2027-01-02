import * as Schema from "effect/Schema";

import { PositiveInt } from "../baseSchemas.ts";

/**
 * The number a sender saw on a picture. It is sent rather than counted from the order, because
 * removing a picture leaves a gap. Absent from older clients and from servers that drop it.
 */
export const PictureNumberFields = {
  pictureNumber: Schema.optional(PositiveInt),
};

/**
 * The highest number a message's sender was shown, sent only when that picture was removed again.
 * Editing the queued message then never gives its number to another picture.
 */
export const LastPictureNumberFields = {
  lastPictureNumber: Schema.optional(PositiveInt),
};
