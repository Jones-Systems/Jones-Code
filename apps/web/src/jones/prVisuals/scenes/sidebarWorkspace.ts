// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.

// The whole workspace with its sidebar: two projects and threads in the states a person sees all
// day (working, idle, settled, and one that woke from a snooze). It is the baseline frame for any
// change to the sidebar, its rows, or the chrome around the chat.
import { page, userEvent } from "vite-plus/test/browser";

import type { SeedThread, SeedThreadState } from "../kit/envAdapter";
import type { VisualScene } from "../kit/sdk";

function thread(
  ctxTheme: string,
  slug: string,
  title: string,
  state: SeedThreadState,
  project?: string,
): SeedThread {
  return {
    id: `${slug}-${ctxTheme}`,
    title,
    state,
    ...(project === undefined ? {} : { project }),
    exchanges: [
      {
        user: `Can you take a look at: ${title.toLowerCase()}?`,
        assistant: `On it. I checked the relevant files for "${title.toLowerCase()}" and have a plan.`,
      },
    ],
  };
}

export const sidebarWorkspace: VisualScene = {
  id: "sidebarWorkspace",
  title: "Workspace with projects and threads",
  async run(ctx) {
    await ctx.prepare({ width: 1440, height: 900, theme: ctx.theme });

    const selected = thread(ctx.theme, "sidebar-review", "Review the release notes", "idle");
    await ctx.mountApp({
      // The fake environment's own project is "render"; the second one is seeded here.
      projects: [{ key: "docs-site", title: "docs-site" }],
      threads: [
        thread(ctx.theme, "sidebar-flaky", "Fix the flaky sidebar test", "running"),
        selected,
        thread(ctx.theme, "sidebar-drafts", "Archive the old drafts", "settled"),
        thread(ctx.theme, "sidebar-standup", "Write the standup summary", "woke"),
        thread(ctx.theme, "sidebar-guide", "Rewrite the onboarding guide", "idle", "docs-site"),
        thread(ctx.theme, "sidebar-links", "Check for broken links", "running", "docs-site"),
      ],
      route: { threadId: selected.id },
    });

    await ctx.waitForVisible('[data-slot="sidebar-inner"]', { label: "the sidebar" });
    for (const shelf of ["working", "settled"]) {
      const toggle = page.getByTestId(`sidebar-${shelf}-shelf-toggle`);
      const element = await ctx.waitForVisible(toggle, { label: `the ${shelf} shelf` });
      if (element.getAttribute("aria-expanded") === "false") await userEvent.click(toggle);
    }
    for (const title of [
      "Fix the flaky sidebar test",
      "Archive the old drafts",
      "Check for broken links",
    ]) {
      await ctx.waitForVisible(page.getByText(title, { exact: true }).first(), {
        label: `the sidebar row "${title}"`,
      });
    }
    await ctx.waitForVisible(page.getByRole("textbox", { name: /^Message /i }).first(), {
      label: "the composer",
    });
    await ctx.settle(500);

    await ctx.capture("workspace", {
      title: "Workspace with two projects and threads in each state",
    });
  },
};
