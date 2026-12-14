// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.

// The chat view of a realistic conversation: Markdown headings, a list, links, a code block and
// an assistant turn, with the composer ready at the bottom. It is the baseline frame for any
// change to how messages, links or code render in a thread. A second frame shows the same
// conversation at a 390x844 phone width, for changes to how the chat lays out when narrow.
import { page } from "vite-plus/test/browser";

import type { VisualScene } from "../kit/sdk";

const ASSISTANT_REPLY = [
  "## Summary",
  "",
  "Both pull requests touch the thread sidebar and keep its connection healthy:",
  "",
  "- [#1688](https://github.com/Jones-Systems/Jones-Code/pull/1688) keeps the connection alive " +
    "while the window is hidden",
  "- [#1696](https://github.com/Jones-Systems/Jones-Code/pull/1696) adds the monitor that reports " +
    "when it is not",
  "",
  "### Where to look",
  "",
  "The width is now clamped in one place, so the layout no longer jumps:",
  "",
  "```ts",
  "export function clampSidebarWidth(next: number): number {",
  "  return Math.min(Math.max(next, MIN_WIDTH), MAX_WIDTH);",
  "}",
  "```",
  "",
  "Run `pnpm test` in `apps/web` to confirm; nothing else needs to change.",
].join("\n");

export const chatThreadLinks: VisualScene = {
  id: "chatThreadLinks",
  title: "Chat conversation with links and code",
  async run(ctx) {
    await ctx.prepare({ width: 1440, height: 900, theme: ctx.theme });

    const threadId = `chat-links-${ctx.theme}`;
    await ctx.mountApp({
      threads: [
        {
          id: threadId,
          title: "Summarize the linked pull requests",
          exchanges: [
            {
              user: "What changed in the sidebar connection work?",
              assistant:
                "Two pull requests landed: one for the keep-alive and one for the monitor.",
            },
            {
              user: "Summarize them and point me at where the width is clamped.",
              assistant: ASSISTANT_REPLY,
            },
          ],
        },
      ],
      route: { threadId },
    });

    await ctx.waitForVisible(page.getByText("Where to look", { exact: true }).first(), {
      label: "the assistant's Markdown reply",
    });
    await ctx.waitForVisible(page.getByRole("textbox", { name: /^Message /i }).first(), {
      label: "the composer",
    });
    // Code highlighting and link decoration land after the first paint.
    await ctx.settle(800);

    await ctx.capture("conversation", {
      title: "Chat view with a Markdown reply, links and code",
    });

    // The same conversation at a phone width. The mounted app reflows in place, which is what a
    // resized window does: the tester viewport and Playwright's page are resized together, and
    // `prepare` fails the scene unless the page really reports 390x844 at the run's pixel ratio.
    // The frame above keeps its own 1440x900 size, because each frame records the viewport it
    // was captured at.
    await ctx.prepare({ width: 390, height: 844, theme: ctx.theme });
    await ctx.waitForVisible(page.getByRole("textbox", { name: /^Message /i }).first(), {
      label: "the composer at the narrow width",
    });
    // Breakpoint-driven layout (a collapsed sidebar, wrapped code) lands after the resize paint.
    await ctx.settle(800);

    await ctx.capture("conversation-narrow", {
      title: "Chat view (narrow mobile viewport)",
    });
  },
};
