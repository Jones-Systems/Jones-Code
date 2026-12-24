import "~/index.css";
import type { DesktopSuperwhisperBridge, SuperwhisperTarget } from "@t3tools/contracts";
import { createRef, useState, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render, stubGlobal } from "../../../test/render";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../../components/ComposerPromptEditorTiptap";
import { ComposerSuperwhisperButton } from "./ComposerSuperwhisperButton";
import { useSuperwhisperStore } from "./superwhisperStore";
import { armFixture, bridgeFixture, localId } from "./superwhisperTestFixtures";

const thread = (threadId: string): SuperwhisperTarget => ({
  kind: "thread",
  environmentId: localId,
  threadId,
});
const target = thread("superwhisper-enter");

type Detect = NonNullable<DesktopSuperwhisperBridge["detectRecording"]>;

function setup(detectRecording?: Detect) {
  useSuperwhisperStore.getState().resetForTests();
  useSuperwhisperStore.setState({ supported: true });
  const { bridge } = bridgeFixture();
  const stub = stubGlobal("desktopBridge", {
    superwhisper: { ...bridge, ...(detectRecording ? { detectRecording } : {}) },
  });
  return {
    bridge,
    [Symbol.dispose]() {
      stub[Symbol.dispose]();
      useSuperwhisperStore.getState().resetForTests();
    },
  };
}

const recording = () => vi.fn<Detect>(async () => ({ available: true }));
const idle = () => vi.fn<Detect>(async () => ({ available: false }));

/** The real editor and button. `onEnter` stands in for Send and Resume. */
function Composer({
  captureTarget = target,
  initialPrompt = "",
  disabled = false,
  onEnter,
}: {
  captureTarget?: SuperwhisperTarget;
  initialPrompt?: string;
  disabled?: boolean;
  onEnter?: (key: string) => void;
}) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [editorRef] = useState(() => createRef<ComposerPromptEditorHandle>());
  return (
    <form onSubmit={(event) => event.preventDefault()}>
      <ComposerPromptEditorTiptap
        editorRef={editorRef}
        value={prompt}
        cursor={0}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={(next) => setPrompt(next)}
        onCommandKeyDown={(key) => {
          if (key !== "Enter") return false;
          onEnter?.(key);
          return true;
        }}
        onPaste={() => {}}
      />
      <ComposerSuperwhisperButton
        target={captureTarget}
        disabled={disabled}
        canCaptureOnEnter={() => prompt.trim().length === 0}
      />
    </form>
  );
}

const editor = () => page.getByTestId("composer-editor");
const waiting = () =>
  page.getByRole("button", { name: "Waiting for Superwhisper recording. Click to cancel." });

async function pressEnterInEditor() {
  await userEvent.click(editor());
  await userEvent.keyboard("{Enter}");
}

async function pressEnterUnfocused() {
  await act(() => (document.activeElement as HTMLElement | null)?.blur());
  expect(document.activeElement).toBe(document.body);
  await userEvent.keyboard("{Enter}");
}

function pressOn(element: Element, init: KeyboardEventInit) {
  element.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      bubbles: true,
      cancelable: true,
      ...init,
    }),
  );
}

it("arms the thread from the empty composer and never cancels it", async () => {
  const detect = recording();
  using fixture = setup(detect);
  const onEnter = vi.fn();
  await using _screen = await render(<Composer onEnter={onEnter} />);
  await pressEnterInEditor();
  await expect.element(waiting()).toBeVisible();
  expect(fixture.bridge.arm).toHaveBeenCalledExactlyOnceWith({ target, modeProfile: "auto" });

  await userEvent.keyboard("{Enter}");
  await pressEnterUnfocused();
  await expect.element(waiting()).toBeVisible();
  expect(fixture.bridge.arm).toHaveBeenCalledOnce();
  expect(fixture.bridge.cancel).not.toHaveBeenCalled();
  expect(detect).toHaveBeenCalledOnce();
  expect(onEnter).not.toHaveBeenCalled();
});

it("does not cancel a capture that is still starting", async () => {
  using fixture = setup(recording());
  const starting = Promise.withResolvers<ReturnType<typeof armFixture>>();
  fixture.bridge.arm.mockReturnValueOnce(starting.promise);
  await using _screen = await render(<Composer />);
  await pressEnterInEditor();
  await expect
    .element(page.getByRole("button", { name: "Starting Superwhisper capture. Click to cancel." }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await act(() => starting.resolve(armFixture(target)));
  await expect.element(waiting()).toBeVisible();
  expect(fixture.bridge.cancel).not.toHaveBeenCalled();
});

it.each([
  ["nothing is recording", idle],
  ["the check fails", () => vi.fn<Detect>(async () => Promise.reject(new Error("Unreadable")))],
  ["the check stalls", () => vi.fn<Detect>(() => new Promise(() => {}))],
])("keeps the composer's own Enter action when %s", async (_case, makeDetect) => {
  const detect = makeDetect();
  using fixture = setup(detect);
  const onEnter = vi.fn();
  await using _screen = await render(<Composer onEnter={onEnter} />);
  await pressEnterInEditor();
  await expect.poll(() => onEnter.mock.calls.length, { timeout: 5_000 }).toBe(1);
  expect(detect).toHaveBeenCalledOnce();
  expect(fixture.bridge.arm).not.toHaveBeenCalled();
});

it("leaves Enter alone on a desktop that cannot report recordings", async () => {
  using fixture = setup();
  const onEnter = vi.fn();
  await using _screen = await render(<Composer onEnter={onEnter} />);
  await pressEnterInEditor();
  expect(onEnter).toHaveBeenCalledOnce();
  await pressEnterUnfocused();
  expect(fixture.bridge.arm).not.toHaveBeenCalled();
});

it("sends a composer with content", async () => {
  const detect = recording();
  using fixture = setup(detect);
  const onEnter = vi.fn();
  await using _screen = await render(<Composer initialPrompt="Ship it" onEnter={onEnter} />);
  await pressEnterInEditor();
  expect(onEnter).toHaveBeenCalledOnce();
  expect(detect).not.toHaveBeenCalled();
  expect(fixture.bridge.arm).not.toHaveBeenCalled();
});

it("does nothing when text arrives while the check runs", async () => {
  const answer = Promise.withResolvers<{ available: boolean }>();
  using fixture = setup(vi.fn<Detect>(() => answer.promise));
  const onEnter = vi.fn();
  await using _screen = await render(<Composer onEnter={onEnter} />);
  await pressEnterInEditor();
  await userEvent.keyboard("typed");
  await expect.poll(() => editor().element().textContent?.length).toBe("typed".length);
  await act(() => answer.resolve({ available: true }));
  expect(fixture.bridge.arm).not.toHaveBeenCalled();
  expect(onEnter).not.toHaveBeenCalled();
});

it("leaves modified, repeated and composing Enter and a disabled button alone", async () => {
  const detect = recording();
  using _fixture = setup(detect);
  await using screen = await render(<Composer />);
  await userEvent.click(editor());
  for (const init of [
    { shiftKey: true },
    { metaKey: true },
    { ctrlKey: true },
    { altKey: true },
    { repeat: true },
    { isComposing: true },
  ]) {
    await act(() => pressOn(editor().element(), init));
    await act(() => pressOn(document.body, init));
  }
  await screen.rerender(<Composer disabled />);
  await pressEnterInEditor();
  await pressEnterUnfocused();
  expect(detect).not.toHaveBeenCalled();
});

it("arms when nothing or plain page content has focus", async () => {
  using fixture = setup(recording());
  await using _screen = await render(
    <>
      <div tabIndex={-1} data-testid="timeline">
        Reading
      </div>
      <Composer />
    </>,
  );
  await pressEnterUnfocused();
  await expect.element(waiting()).toBeVisible();
  await waiting().click();
  await expect.element(waiting()).not.toBeInTheDocument();

  // The desktop gives every capture its own ID; the store ignores a cancelled one.
  fixture.bridge.arm.mockResolvedValueOnce(armFixture(target, "arm-2"));
  await page.getByTestId("timeline").click();
  await expect.element(page.getByTestId("timeline")).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(waiting()).toBeVisible();
  expect(fixture.bridge.arm).toHaveBeenCalledTimes(2);
});

const enterOwners: Record<string, ReactNode> = {
  "a button": <button data-testid="focused">Other</button>,
  "a link": (
    <a data-testid="focused" href="#other">
      Other
    </a>
  ),
  "an input": <input data-testid="focused" />,
  "a terminal": (
    <div data-terminal-owner="drawer">
      <div data-testid="focused" tabIndex={0} />
    </div>
  ),
  "a menu": (
    <div role="menu">
      <div data-testid="focused" role="menuitemradio" aria-checked={false} tabIndex={0} />
    </div>
  ),
  "a dialog": (
    <div role="dialog" aria-modal="true">
      <div data-testid="focused" tabIndex={0} />
    </div>
  ),
  "a control that handles Enter": (
    <div data-testid="focused" tabIndex={0} onKeyDown={(event) => event.preventDefault()} />
  ),
};

it.each(Object.keys(enterOwners))("leaves Enter to %s", async (name) => {
  const detect = recording();
  using _fixture = setup(detect);
  await using _screen = await render(
    <>
      {enterOwners[name]}
      <Composer />
    </>,
  );
  await act(() => (page.getByTestId("focused").element() as HTMLElement).focus());
  await expect.element(page.getByTestId("focused")).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(detect).not.toHaveBeenCalled();
});

it("arms only the thread in the pane being read", async () => {
  const pane = thread("superwhisper-enter-pane");
  using fixture = setup(recording());
  await using _screen = await render(
    <>
      <p>Main thread</p>
      <Composer />
      <div data-side-chat-pane="">
        <p>Pane thread</p>
        <Composer captureTarget={pane} />
      </div>
    </>,
  );
  await page.getByText("Pane thread").click();
  await pressEnterUnfocused();
  await expect.poll(() => fixture.bridge.arm.mock.calls.length).toBe(1);
  expect(fixture.bridge.arm).toHaveBeenLastCalledWith({ target: pane, modeProfile: "auto" });

  await page.getByText("Main thread").click();
  await pressEnterUnfocused();
  await expect.poll(() => fixture.bridge.arm.mock.calls.length).toBe(2);
  expect(fixture.bridge.arm).toHaveBeenLastCalledWith({ target, modeProfile: "auto" });
});
