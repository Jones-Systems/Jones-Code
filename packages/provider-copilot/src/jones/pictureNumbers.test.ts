import { assert, it } from "@effect/vitest";
import { ChatAttachmentId, ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  COPILOT_TEST_LAYER,
  FakeCopilotRuntime,
  makeFakeCopilotAdapter,
} from "../server/fakeCopilotSdk.ts";
import type { CopilotMessageOptions } from "../server/sdk.ts";

const numberedPictures = Effect.gen(function* () {
  const host = yield* ProviderHost.ProviderHost;
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.forEach([1, 3], (pictureNumber) => {
    const attachment = ChatImageAttachment.make({
      type: "image",
      id: ChatAttachmentId.make(`picture-${pictureNumber}`),
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 3,
      pictureNumber,
    });
    return fs
      .writeFile(host.resolveAttachmentPath(attachment)!, new Uint8Array([1, 2, pictureNumber]))
      .pipe(Effect.as(attachment));
  });
});

it.effect("tells Copilot which number is which picture", () =>
  Effect.gen(function* () {
    const sent: Array<CopilotMessageOptions> = [];
    const copilot = new FakeCopilotRuntime();
    copilot.onSend = (session, message) => {
      sent.push(message);
      session.reply(message, "ok");
    };
    const harness = yield* AdapterHarness.open(yield* makeFakeCopilotAdapter(copilot), {
      cwd: "/work/project",
      model: "auto",
    });
    const thread = yield* harness.ensureThread();
    yield* thread.turn("Use screenshot 3", { attachments: yield* numberedPictures });
    assert.match(sent[0]!.prompt, /\(picture 1\) is saved at: \S+picture-1\]/);
    assert.match(sent[0]!.prompt, /\(picture 3\) is saved at: \S+picture-3\]/);
    assert.include(sent[0]!.prompt, "Image data is in this order: picture 1, picture 3.");
    assert.lengthOf(sent[0]!.attachments ?? [], 2);
  }).pipe(Effect.scoped, Effect.provide(COPILOT_TEST_LAYER)),
);
