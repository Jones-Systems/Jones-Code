// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.

// The scripts block anchors revisions without the side-chat action. The second frame
// requires opening a side chat while the parent keeps its draft.
import { cdp, page, userEvent, type Locator } from "vite-plus/test/browser";

import type { VisualScene } from "../kit/sdk";

const PROJECT_ACTIONS = '[data-thread-details-block-id="scripts"]';
// One input event, where typing a key at a time takes seconds on a loaded runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });
const textOf = (locator: Locator) => locator.elements()[0]?.textContent ?? "";

export const threadDetailsSideChat: VisualScene = {
  id: "threadDetailsSideChat",
  title: "Thread Details: Start Side Chat",
  async run(ctx) {
    await ctx.prepare({ width: 1440, height: 900, theme: ctx.theme });

    // Thread ids carry the theme so a second run never inherits the first one's draft.
    const parentId = `details-side-parent-${ctx.theme}`;
    const parentTitle = "Align the thread details actions";
    const app = await ctx.mountApp({
      threads: [
        {
          id: parentId,
          title: parentTitle,
          project: "web-app",
          exchanges: [
            {
              user: "The project actions in the details card are out of order. Can you fix that?",
              assistant:
                "I moved the project actions above the version-control rows and kept the rest of " +
                "the card as it was.\n\n- checked `ThreadDetailsPanel.tsx`\n- ran the tests",
            },
          ],
        },
      ],
      // Two scripts, so the project actions block renders on every revision.
      projects: [
        {
          key: "web-app",
          title: "web-app",
          scripts: [
            { id: "dev", name: "Dev server", command: "pnpm dev", icon: "play" },
            { id: "test", name: "Run tests", command: "pnpm test", icon: "test" },
          ],
        },
      ],
      route: { threadId: parentId },
      // The head's action stays disabled unless the environment advertises side chat digests.
      serverCapabilities: { sideChatDigest: true },
      acceptCommands: true,
    });

    const editor = page.getByRole("textbox", { name: `Message ${parentTitle}`, exact: true });
    await ctx.waitForVisible(editor, { label: "the parent thread's composer" });
    await userEvent.click(editor);
    await insertText("main draft");
    await ctx.waitUntil("the main draft to reach the composer", () =>
      textOf(editor).includes("main draft"),
    );

    if (!(await ctx.isVisible(PROJECT_ACTIONS, 3_000))) app.openThreadDetails(parentId);

    const startSideChat = page.getByRole("button", { name: "Start Side Chat", exact: true });
    await ctx.captureAnchored("details-panel", {
      title: "Thread Details: Start Side Chat action",
      anchor: PROJECT_ACTIONS,
      target: startSideChat,
      absentOnBaseReason: "Thread Details has no Start Side Chat action on the base.",
    });

    await ctx.captureWhenPresent("side-chat-open", {
      title: "Start Side Chat (side chat open, main draft kept)",
      target: startSideChat,
      absentOnBaseReason: "There is no Start Side Chat action to start a side chat from.",
      actAndCapture: async () => {
        await userEvent.click(startSideChat);
        const fork = await ctx.waitUntil(
          "Start Side Chat to dispatch one thread.fork",
          () => {
            const forks = app.environment
              .dispatchedCommands()
              .filter((command) => command.type === "thread.fork");
            return forks.length === 1 ? forks[0] : undefined;
          },
          { timeoutMs: 15_000 },
        );
        // The server's answer: the side chat's thread joins the shell.
        const sideTitle = fork.title ?? "Side chat";
        await app.environment.addSideChat({
          id: fork.targetThreadId,
          parentId,
          title: sideTitle,
        });
        await ctx.waitForVisible(
          page.getByRole("textbox", { name: `Message ${sideTitle}`, exact: true }),
          { label: "the side chat's composer" },
        );
        // Starting a side chat must not touch the parent's draft.
        await ctx.waitUntil("the parent's draft to be kept", () =>
          textOf(editor).includes("main draft"),
        );
      },
    });
  },
};
