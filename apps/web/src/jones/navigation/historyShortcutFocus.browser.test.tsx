import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { useFocusComposerOnThreadOpen } from "../../components/chat/useFocusComposerOnThreadOpen";
import {
  consumeHistoryShortcutNavigation,
  markHistoryShortcutNavigation,
} from "./historyShortcutFocus";

function ThreadProbe(props: { threadId: string }) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useFocusComposerOnThreadOpen(
    scopeThreadRef(EnvironmentId.make("history"), ThreadId.make(props.threadId)),
    root,
    true,
    false,
    () => composerRef.current?.focus(),
  );
  return (
    <div ref={setRoot}>
      <button type="button">Timeline</button>
      <textarea aria-label="Message" ref={composerRef} />
    </div>
  );
}

it("leaves the composer unfocused when a history shortcut opens a thread", async () => {
  using _frames = fakeTimers();
  await using screen = await render(<ThreadProbe threadId="alpha" />, { router: false });
  await act(() => vi.advanceTimersToNextFrame());
  const composer = screen.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toHaveFocus();

  const timeline = screen.getByRole("button", { name: "Timeline" });
  timeline.element().focus();
  markHistoryShortcutNavigation();
  await screen.rerender(<ThreadProbe threadId="beta" />);
  await act(() => vi.advanceTimersToNextFrame());
  await expect.element(timeline).toHaveFocus();

  // Opening a thread any other way still focuses its composer.
  await screen.rerender(<ThreadProbe threadId="gamma" />);
  await act(() => vi.advanceTimersToNextFrame());
  await expect.element(composer).toHaveFocus();
});

it("skips composer focus once for thread entry right after a history shortcut", () => {
  markHistoryShortcutNavigation(1_000);

  expect(consumeHistoryShortcutNavigation(1_400)).toBe(true);
  expect(consumeHistoryShortcutNavigation(1_500)).toBe(false);
});

it("lets a later thread open focus the composer when the shortcut went nowhere", () => {
  markHistoryShortcutNavigation(1_000);

  expect(consumeHistoryShortcutNavigation(3_001)).toBe(false);
});
