import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";

/**
 * A number belongs to its picture until the message is sent or its draft is cleared. Removal leaves
 * a gap, so a number already typed can name a removed picture but never a different one.
 */

interface NumberedAttachment {
  readonly id: string;
  readonly pictureNumber?: number | undefined;
}

interface SentAttachment extends NumberedAttachment {
  readonly type: string;
  readonly mimeType: string;
}

/** An attachment's number. Files never have one, so any attachment can be asked. */
export function pictureNumberOf(attachment: object): number | undefined {
  return "pictureNumber" in attachment
    ? (attachment.pictureNumber as number | undefined)
    : undefined;
}

/** Spread into a copy of an attachment, so the copy keeps its number. */
export function pictureNumberField(attachment: object): { readonly pictureNumber?: number } {
  const pictureNumber = pictureNumberOf(attachment);
  return pictureNumber === undefined ? {} : { pictureNumber };
}

/** Numbers the draft's pictures that have none. Returns the same array when nothing changed. */
export function numberPictures<T extends NumberedAttachment>(input: {
  readonly attachments: ReadonlyArray<T>;
  readonly isPicture: (attachment: T) => boolean;
  /** Attachments the draft already held. Their numbers stand. */
  readonly held: ReadonlyArray<{ readonly id: string }>;
  /** The highest number the draft has handed out, including to pictures removed since. */
  readonly last: number;
  /** A higher number to count on from, used by pictures that left before these came back. */
  readonly countFrom?: number | undefined;
  /** True while a picture added earlier is still being prepared and belongs in front of this one. */
  readonly waits?: ((attachment: T) => boolean) | undefined;
}): { readonly attachments: ReadonlyArray<T>; readonly last: number } {
  const heldIds = new Set(input.held.map(({ id }) => id));
  const numbers = new Map<string, number>();
  const used = new Set<number>();
  const keep = (attachment: T, number: number) => {
    numbers.set(attachment.id, number);
    used.add(number);
  };
  const pictures = input.attachments.filter(input.isPicture);
  for (const picture of pictures) {
    if (heldIds.has(picture.id) && picture.pictureNumber !== undefined) {
      keep(picture, picture.pictureNumber);
    }
  }
  // A picture that comes back, such as after a failed send, keeps its number unless this draft
  // has already used it.
  const before = Math.max(input.last, ...used);
  for (const picture of pictures) {
    const number = picture.pictureNumber;
    if (numbers.has(picture.id) || number === undefined) continue;
    if (number > before && !used.has(number)) keep(picture, number);
  }
  let last = Math.max(before, input.countFrom ?? 0, ...used);
  for (const picture of pictures) {
    if (numbers.has(picture.id)) continue;
    if (picture.pictureNumber === undefined && input.waits?.(picture)) continue;
    keep(picture, ++last);
  }
  const changed = pictures.some((picture) => numbers.get(picture.id) !== picture.pictureNumber);
  return {
    last,
    attachments: changed
      ? input.attachments.map((attachment) => {
          const pictureNumber = numbers.get(attachment.id);
          return pictureNumber === undefined || pictureNumber === attachment.pictureNumber
            ? attachment
            : { ...attachment, pictureNumber };
        })
      : input.attachments,
  };
}

/** The highest number a sent message's pictures have used, for an edit that adds more. */
export function lastPictureNumberOf(message: {
  readonly attachments: ReadonlyArray<object>;
  readonly context?: { readonly lastPictureNumber?: number | undefined } | undefined;
}): number {
  return Math.max(
    message.context?.lastPictureNumber ?? 0,
    ...message.attachments.map((attachment) => pictureNumberOf(attachment) ?? 0),
  );
}

/**
 * A message's context with the highest number its sender was shown, when that is not already clear
 * from the pictures being sent.
 */
export function withLastPictureNumber<C extends OrchestrationMessageContext | undefined>(
  context: C,
  last: number | undefined,
  attachments: ReadonlyArray<object>,
): C | OrchestrationMessageContext {
  if (last === undefined || last <= lastPictureNumberOf({ attachments })) return context;
  return { version: 1, records: [], ...context, lastPictureNumber: last };
}

/**
 * Tells the agent how the numbers it was given relate to the pictures. Providers receive the image
 * data as separate unnamed parts, in attachment order.
 */
export function pictureNumbersNote(
  attachments: ReadonlyArray<SentAttachment>,
  sendsImageData: (attachment: SentAttachment) => boolean,
): string | null {
  const numbered = attachments.filter((attachment) => pictureNumberOf(attachment) !== undefined);
  if (numbered.length === 0) return null;
  const order = attachments
    .filter(sendsImageData)
    .map((attachment) => {
      const number = pictureNumberOf(attachment);
      return number === undefined ? "an unnumbered picture" : `picture ${number}`;
    })
    .join(", ");
  return `[The sender sees these numbers on this message's pictures, so "screenshot 2" or "picture 2" means picture 2. A skipped number is a picture removed before sending.${order ? ` Image data is in this order: ${order}.` : ""}]`;
}

/** Attachments of an earlier message, whose numbers would clash with the current one's. */
export function withoutPictureNumbers<T extends { readonly type: string }>(
  attachments: ReadonlyArray<T>,
): T[] {
  return attachments.map((attachment) => {
    if (pictureNumberOf(attachment) === undefined) return attachment;
    const { pictureNumber: _number, ...rest } = attachment as T & { pictureNumber?: number };
    return rest as unknown as T;
  });
}

/**
 * Joins the attachments of several messages delivered as one turn. Each message counts its own
 * pictures from 1, so the numbers move out of the attachments and into that message's `note`.
 */
export function joinNumberedAttachments<T extends { readonly id: string; readonly type: string }>(
  messages: ReadonlyArray<ReadonlyArray<T>>,
): { readonly attachments: T[]; readonly notes: ReadonlyArray<string | null> } {
  if (messages.length < 2) {
    return { attachments: messages.flat(), notes: messages.map(() => null) };
  }
  return {
    notes: messages.map((attachments) => {
      const pictures = attachments.flatMap((attachment) => {
        const number = pictureNumberOf(attachment);
        return number === undefined ? [] : [`picture ${number} is attachment ${attachment.id}`];
      });
      return pictures.length === 0
        ? null
        : `[Numbers the sender sees on this message's pictures: ${pictures.join(", ")}.]`;
    }),
    attachments: withoutPictureNumbers(messages.flat()),
  };
}
