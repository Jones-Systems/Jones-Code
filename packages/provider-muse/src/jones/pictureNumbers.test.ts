import { assert, it } from "@effect/vitest";
import { ChatAttachmentId, ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { MUSE_TEST_LAYER, makeFakeMuse, openMuseHarness } from "../server/fakeMuseHost.ts";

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

it.effect("tells Muse which number is which picture", () =>
  Effect.gen(function* () {
    const model = "muse-spark-1.3-contributor";
    const fake = yield* makeFakeMuse({ idPrefix: "native", defaultModelId: model });
    const { thread } = yield* openMuseHarness(fake, {
      modelSelection: { instanceId: ProviderInstanceId.make("muse_work"), model },
    });
    yield* thread.startTurn("Use screenshot 3", { attachments: yield* numberedPictures });
    const { params } = yield* fake.takeCall("turn/start");
    const parts = params.input as ReadonlyArray<{ readonly type: string; readonly text?: string }>;
    const text = parts.flatMap((part) => part.text ?? []).join("\n");
    assert.match(text, /\(picture 1\) is saved at: \S+picture-1\]/);
    assert.match(text, /\(picture 3\) is saved at: \S+picture-3\]/);
    assert.include(text, "Image data is in this order: picture 1, picture 3.");
    assert.lengthOf(
      parts.filter((part) => part.type === "image"),
      2,
    );
  }).pipe(Effect.scoped, Effect.provide(MUSE_TEST_LAYER)),
);
