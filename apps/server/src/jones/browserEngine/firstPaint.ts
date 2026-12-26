import type { CDPSession } from "playwright-core";

/**
 * Full Chrome leaves the first frame of a page out of a screencast when the navigation moved the
 * tab to another renderer, so a page that then sits still would never show. The headless shell
 * sends it. `refresh` should start the screencast again.
 */
export const onFirstPaint = async (
  cdp: Pick<CDPSession, "on" | "send">,
  refresh: () => void,
): Promise<void> => {
  let mainFrame: string | undefined;
  cdp.on("Page.frameNavigated", ({ frame }) => {
    if (frame.parentId === undefined) mainFrame = frame.id;
  });
  cdp.on("Page.lifecycleEvent", ({ name, frameId }) => {
    // An empty page never paints, and its load still has to replace the page before it.
    if (frameId === mainFrame && (name === "firstPaint" || name === "load")) refresh();
  });
  await cdp.send("Page.enable");
  // A popup may have navigated before this listened.
  mainFrame ??= (await cdp.send("Page.getFrameTree")).frameTree.frame.id;
  await cdp.send("Page.setLifecycleEventsEnabled", { enabled: true });
};
