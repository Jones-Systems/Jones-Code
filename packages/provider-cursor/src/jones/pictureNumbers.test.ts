import { assert, it } from "@effect/vitest";
import { ChatAttachmentId, ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import * as Effect from "effect/Effect";

import {
  CURSOR_TEST_LAYER,
  cursorRunResult,
  openCursorHarness,
} from "../server/fakeCursorRunner.ts";

it.effect("tells Cursor which number is which picture", () =>
  Effect.gen(function* () {
    const sent: Array<string> = [];
    const { thread } = yield* openCursorHarness({
      agentId: "native-cursor-pictures",
      onSend: ({ input, agentId, runId }) => {
        sent.push(typeof input.message === "string" ? input.message : input.message.text);
        return Effect.succeed({
          agentId,
          runId,
          wait: Effect.succeed(cursorRunResult("finished", { id: runId })),
          cancel: Effect.void,
        });
      },
    });
    // SVG pictures reach Cursor by path alone, so the test needs no image files.
    const attachments = [1, 3].map((pictureNumber) =>
      ChatImageAttachment.make({
        type: "image",
        id: ChatAttachmentId.make(`picture-${pictureNumber}`),
        name: "image.svg",
        mimeType: "image/svg+xml",
        sizeBytes: 3,
        pictureNumber,
      }),
    );
    yield* thread.turn("Use screenshot 3", { attachments });
    assert.match(sent[0]!, /"image\.svg" \(picture 1\) is saved at: \S+picture-1\]/);
    assert.match(sent[0]!, /"image\.svg" \(picture 3\) is saved at: \S+picture-3\]/);
  }).pipe(Effect.scoped, Effect.provide(CURSOR_TEST_LAYER)),
);
