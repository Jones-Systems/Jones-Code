import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { useFocusComposerOnThreadOpen } from "../../components/chat/useFocusComposerOnThreadOpen";
import { markHistoryShortcutNavigation } from "./historyShortcutFocus";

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
