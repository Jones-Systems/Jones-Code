import { expect, it, vi } from "vite-plus/test";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { act, render } from "../../../test/render";
import { pendingSends } from "./store";
import { PendingSendStatus } from "./PendingSendStatus";
const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");
const messageId = MessageId.make("message");

it("keeps uncertain delivery across navigation and dismisses only the selected row", async () => {
  using _pendingCleanup = {
    [Symbol.dispose]: () => {
      for (const entry of pendingSends.getSnapshot()) pendingSends.dismiss(entry.key);
    },
  };
  const key = pendingSends.admit(environmentId, threadId, {
    id: messageId,
    role: "user",
    text: "hello",
    runId: null,
    createdAt: "2026-10-26T20:00:00Z",
    updatedAt: "2026-10-26T20:00:00Z",
    streaming: false,
  });
  pendingSends.issuing(key);
  pendingSends.finish(key, false);
  await using first = await render(
    <PendingSendStatus environmentId={environmentId} threadId={threadId} messageId={messageId} />,
  );
  await expect.element(first.getByText("Waiting for confirmation")).toBeVisible();
  await first.unmount();
  expect(pendingSends.getSnapshot()).toHaveLength(1);
  await using next = await render(
    <PendingSendStatus environmentId={environmentId} threadId={threadId} messageId={messageId} />,
  );
  await expect.element(next.getByText("Kept in this window")).toBeVisible();
  await next.getByRole("button", { name: "Dismiss unsent message" }).click();
  expect(pendingSends.getSnapshot()).toEqual([]);
});
it("shows a static sending indicator immediately without a label timer", async () => {
  using _pendingCleanup = {
    [Symbol.dispose]: () => {
      for (const entry of pendingSends.getSnapshot()) pendingSends.dismiss(entry.key);
    },
  };
  pendingSends.admit(environmentId, threadId, {
    id: messageId,
    role: "user",
    text: "hello",
    runId: null,
    createdAt: "2026-10-26T20:00:00Z",
    updatedAt: "2026-10-26T20:00:00Z",
    streaming: false,
  });
  await using screen = await render(
    <PendingSendStatus environmentId={environmentId} threadId={threadId} messageId={messageId} />,
  );
  await expect.element(screen.getByRole("status")).toHaveTextContent("Sending");
  await act(() => pendingSends.failBeforeDispatch(environmentId, threadId, messageId));
  await expect.element(screen.getByText("Couldn't send")).toBeVisible();
});

it("offers Retry and Copy on a kept failed row without savedKey and hides them when restored", async () => {
  using _pendingCleanup = {
    [Symbol.dispose]: () => {
      for (const entry of pendingSends.getSnapshot()) pendingSends.dismiss(entry.key);
    },
  };
  const key = pendingSends.admit(environmentId, threadId, {
    id: messageId,
    role: "user",
    text: "See attached",
    attachments: [
      {
        type: "file",
        id: "unbacked-file",
        name: "notes.pdf",
        mimeType: "application/pdf",
        sizeBytes: 12,
        downloadable: false,
      },
    ],
    runId: null,
    createdAt: "2026-10-26T20:00:00Z",
    updatedAt: "2026-10-26T20:00:00Z",
    streaming: false,
  });
  const resend = vi.fn(async () => undefined);
  const copy = vi.fn();
  pendingSends.failBeforeDispatch(environmentId, threadId, messageId);
  pendingSends.resendWith(key, resend);
  pendingSends.copyWith(key, copy);

  await using screen = await render(
    <PendingSendStatus environmentId={environmentId} threadId={threadId} messageId={messageId} />,
  );
  await expect.element(screen.getByText("Couldn't send")).toBeVisible();
  const retryButton = screen.getByRole("button", { name: "Retry sending this message" });
  const copyButton = screen.getByRole("button", { name: "Copy", exact: true });
  await expect.element(retryButton).toBeVisible();
  await expect.element(copyButton).toBeVisible();

  await retryButton.click();
  expect(resend).toHaveBeenCalledTimes(1);
  await copyButton.click();
  expect(copy).toHaveBeenCalledTimes(1);

  await act(() => pendingSends.markRestored(key));
  await expect.element(retryButton).not.toBeInTheDocument();
  await expect.element(copyButton).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Dismiss unsent message" }))
    .toBeVisible();
});

it("omits Copy on a failed row with only uncopyable attachments and no text", async () => {
  using _pendingCleanup = {
    [Symbol.dispose]: () => {
      for (const entry of pendingSends.getSnapshot()) pendingSends.dismiss(entry.key);
    },
  };
  const inlineChip = formatInlineContextReference({
    kind: "file",
    contextId: toKindScopedComposerContextId("file", "unbacked-only"),
    label: "notes.pdf",
  });
  for (const text of ["", ATTACHMENT_ONLY_BOOTSTRAP_PROMPT, inlineChip]) {
    for (const entry of pendingSends.getSnapshot()) pendingSends.dismiss(entry.key);
    pendingSends.admit(environmentId, threadId, {
      id: messageId,
      role: "user",
      text,
      attachments: [
        {
          type: "file",
          id: "unbacked-only",
          name: "notes.pdf",
          mimeType: "application/pdf",
          sizeBytes: 12,
          downloadable: false,
        },
      ],
      runId: null,
      createdAt: "2026-10-26T20:00:00Z",
      updatedAt: "2026-10-26T20:00:00Z",
      streaming: false,
    });
    pendingSends.failBeforeDispatch(environmentId, threadId, messageId);

    await using screen = await render(
      <PendingSendStatus environmentId={environmentId} threadId={threadId} messageId={messageId} />,
    );
    await expect.element(screen.getByText("Couldn't send")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Copy", exact: true }))
      .not.toBeInTheDocument();
  }
});
