import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, onTestFinished } from "vite-plus/test";

import { act, render } from "../../test/render";
import { ThreadUpdatesHeldContext, useHoldableAtomValue } from "./threadUpdateHold";

const paneThread: ScopedThreadRef = {
  environmentId: EnvironmentId.make("hold-env"),
  threadId: ThreadId.make("pane-thread"),
};
const otherThread: ScopedThreadRef = {
  environmentId: EnvironmentId.make("hold-env"),
  threadId: ThreadId.make("side-thread"),
};

function harness(initial: string | null = "first", reader: ScopedThreadRef = paneThread) {
  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());
  const text = Atom.make<string | null>(initial).pipe(Atom.keepAlive);
  const renders = { count: 0 };
  function Probe() {
    renders.count += 1;
    return <p data-testid="value">{useHoldableAtomValue(text, reader) ?? "loading"}</p>;
  }
  /** `undefined` renders outside any pane, as the main chat does. */
  const ui = (held: boolean | undefined) => (
    <RegistryContext.Provider value={registry}>
      {held === undefined ? (
        <Probe />
      ) : (
        <ThreadUpdatesHeldContext value={held ? scopedThreadKey(paneThread) : null}>
          <Probe />
        </ThreadUpdatesHeldContext>
      )}
    </RegistryContext.Provider>
  );
  return { registry, text, renders, ui };
}

it("follows the atom outside a holding pane, as the main chat does", async () => {
  const { registry, text, ui } = harness();
  await using screen = await render(ui(undefined), { router: false });
  const value = screen.getByTestId("value");
  await expect.element(value).toHaveTextContent("first");

  await act(() => registry.set(text, "second"));
  await expect.element(value).toHaveTextContent("second");
});

it("holds without re-rendering, then catches up in one update on release", async () => {
  const { registry, text, renders, ui } = harness();
  await using screen = await render(ui(false), { router: false });
  const value = screen.getByTestId("value");
  await expect.element(value).toHaveTextContent("first");

  await screen.rerender(ui(true));
  await expect.element(value).toHaveTextContent("first");
  const rendersWhenHeld = renders.count;

  await act(() => registry.set(text, "streamed 1"));
  await act(() => registry.set(text, "streamed 2"));
  await act(() => registry.set(text, "final"));
  expect(renders.count).toBe(rendersWhenHeld);
  await expect.element(value).toHaveTextContent("first");

  await screen.rerender(ui(false));
  await expect.element(value).toHaveTextContent("final");

  await act(() => registry.set(text, "live again"));
  await expect.element(value).toHaveTextContent("live again");
});

it("shows the current value when it mounts already held, then holds it", async () => {
  const { registry, text, ui } = harness();
  registry.set(text, "before mount");
  await using screen = await render(ui(true), { router: false });
  const value = screen.getByTestId("value");
  await expect.element(value).toHaveTextContent("before mount");

  await act(() => registry.set(text, "after mount"));
  await expect.element(value).toHaveTextContent("before mount");
});

it("never holds a read that has not loaded, so the thread appears when it arrives", async () => {
  const { registry, text, ui } = harness(null);
  await using screen = await render(ui(true), { router: false });
  const value = screen.getByTestId("value");
  await expect.element(value).toHaveTextContent("loading");

  await act(() => registry.set(text, "loaded"));
  await expect.element(value).toHaveTextContent("loaded");

  await act(() => registry.set(text, "streamed"));
  await expect.element(value).toHaveTextContent("loaded");
});

it("keeps another thread shown inside the pane live", async () => {
  const { registry, text, ui } = harness("first", otherThread);
  await using screen = await render(ui(true), { router: false });
  const value = screen.getByTestId("value");

  await act(() => registry.set(text, "side thread update"));
  await expect.element(value).toHaveTextContent("side thread update");
});
