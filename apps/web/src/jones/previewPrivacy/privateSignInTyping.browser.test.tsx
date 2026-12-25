import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import {
  shouldPasteToFocusComposer,
  shouldTypeToFocusComposer,
} from "../../components/chat/composerFocusRedirect";

/** Presses a key and pastes with nothing focused, and returns what the composer would take. */
async function takenByComposer() {
  const taken: string[] = [];
  using cleanup = new DisposableStack();
  const stop = cleanup.adopt(new AbortController(), (controller) => controller.abort());
  const options = { capture: true, signal: stop.signal };
  window.addEventListener(
    "keydown",
    (event) => shouldTypeToFocusComposer(event) && taken.push(`key ${event.key}`),
    options,
  );
  window.addEventListener(
    "paste",
    (event) => shouldPasteToFocusComposer(event) && taken.push("paste"),
    options,
  );
  await userEvent.keyboard("p");
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", "made-up-password");
  document.body.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true }));
  return taken;
}

it("keeps stray typing and pastes out of the composer while a private sign-in shows", async () => {
  expect(await takenByComposer()).toEqual(["key p", "paste"]);

  using cleanup = new DisposableStack();
  const bar = cleanup.adopt(document.createElement("div"), (element) => element.remove());
  bar.dataset.privateSignIn = "";
  bar.textContent = "Private sign-in.";
  document.body.append(bar);
  expect(await takenByComposer()).toEqual([]);

  // A thread kept in the background must not stop typing in the one on screen.
  bar.style.display = "none";
  expect(await takenByComposer()).toEqual(["key p", "paste"]);
});
