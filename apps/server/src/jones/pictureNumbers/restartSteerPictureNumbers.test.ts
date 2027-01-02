import { assert, it } from "@effect/vitest";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as Effect from "effect/Effect";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { restartSteerPrompt } from "../../orchestration-v2/restartSteerPrompt.ts";

const picture = (id: string, pictureNumber: number) => ({
  type: "image" as const,
  id,
  name: "image.png",
  mimeType: "image/png",
  sizeBytes: 1,
  pictureNumber,
});

it.effect("keeps two steered messages' picture 1 apart when a restart sends them together", () =>
  Effect.gen(function* () {
    const attempt = {
      runId: "run",
      attemptOrdinal: 2,
      providerInstanceId: "codex",
      providerThreadId: "provider-thread",
      reason: "steering_restart",
    } as unknown as OrchestrationV2RunAttempt;
    const earlier = {
      type: "user_message",
      messageId: "earlier",
      providerThreadId: "provider-thread",
      inputIntent: "steer",
      createdBy: "user",
      ordinal: 1,
      text: "Crop picture 1",
      attachments: [picture("first", 1)],
    };
    const { promptText, promptAttachments } = yield* restartSteerPrompt({
      attempt,
      attempts: [{ ...attempt, attemptOrdinal: 1 }],
      providerMessage: {
        id: "latest",
        threadId: "thread",
        role: "user",
        createdBy: "user",
        text: "Also crop picture 1",
        attachments: [picture("second", 1)],
      } as unknown as OrchestrationV2ConversationMessage,
      manualResume: false,
      session: {
        supportsRestartSteerReceipts: () => true,
      } as unknown as ProviderAdapterSessionRuntime,
    }).pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        getThreadRecords: () => Effect.succeed({ turnItems: [earlier] }),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
    );
    const sent = yield* providerMessageTextWithAttachmentPaths({
      text: promptText,
      attachments: promptAttachments,
      resolveAttachmentPath: ({ id }) => `/attachments/${id}.png`,
    });
    assert.match(sent, /Crop picture 1\n\n\[Numbers [^\]]+: picture 1 is attachment first\.\]/);
    assert.match(
      sent,
      /Also crop picture 1\n\n\[Numbers [^\]]+: picture 1 is attachment second\.\]/,
    );
    assert.notInclude(sent, "(picture 1)");
  }),
);
