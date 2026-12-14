// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.

// The command palette opened over a workspace and filtered by a typed query: the matching
// threads stay, the unrelated ones drop out. It is the baseline frame for any change to the
// palette's rows, grouping, input or footer.
//
// The palette is never imported or rendered here. The real app mounts it in its shell; the scene
// opens it through the command palette bus, which is what the app's own Mod+K handler calls (the
// production bootstrap that binds the shortcut is not part of this harness), and then types into
// its search box and reads it by role, as a person would.
import { page, userEvent } from "vite-plus/test/browser";

import * as PaletteBus from "~/commandPaletteBus";

import type { SeedThread } from "../kit/envAdapter";
import type { VisualScene } from "../kit/sdk";

const QUERY = "sidebar";
const FLAKY_TITLE = "Fix the flaky sidebar test";
const SPACING_TITLE = "Review the sidebar spacing";
const STANDUP_TITLE = "Write the standup summary";
const DRAFTS_TITLE = "Archive the old drafts";
const GUIDE_TITLE = "Rewrite the onboarding guide";
const MATCHING_TITLES = [FLAKY_TITLE, SPACING_TITLE];
const UNRELATED_TITLES = [STANDUP_TITLE, DRAFTS_TITLE, GUIDE_TITLE];

function seedThread(ctxTheme: string, slug: string, title: string, project?: string): SeedThread {
  return {
    id: `${slug}-${ctxTheme}`,
    title,
    ...(project === undefined ? {} : { project }),
    exchanges: [
      {
        user: `Can you take a look at: ${title.toLowerCase()}?`,
        assistant: `On it. I checked the relevant files and have a plan for "${title.toLowerCase()}".`,
      },
    ],
  };
}

// The camera runs against older revisions, so the bus is read through its namespace: a revision
// without it fails this scene with a clear message instead of failing the whole module graph.
function readOpenCommandPalette(): typeof PaletteBus.openCommandPalette {
  const bus = PaletteBus as unknown as Readonly<Record<string, unknown>>;
  const open = bus.openCommandPalette;
  if (typeof open !== "function") {
    throw new Error(
      "This revision has no command palette bus (commandPaletteBus.openCommandPalette).",
    );
  }
  return open as typeof PaletteBus.openCommandPalette;
}

export const commandPalette: VisualScene = {
  id: "commandPalette",
  title: "Command palette with filtered search results",
  async run(ctx) {
    await ctx.prepare({ width: 1440, height: 900, theme: ctx.theme });

    const selected = seedThread(ctx.theme, "palette-standup", STANDUP_TITLE);
    await ctx.mountApp({
      // The fake environment's own project is "render"; the second one is seeded here.
      projects: [{ key: "docs-site", title: "docs-site" }],
      threads: [
        seedThread(ctx.theme, "palette-flaky", FLAKY_TITLE),
        seedThread(ctx.theme, "palette-spacing", SPACING_TITLE, "docs-site"),
        selected,
        seedThread(ctx.theme, "palette-drafts", DRAFTS_TITLE),
        seedThread(ctx.theme, "palette-guide", GUIDE_TITLE, "docs-site"),
      ],
      route: { threadId: selected.id },
    });

    await ctx.waitForVisible('[data-slot="sidebar-inner"]', { label: "the sidebar" });
    await ctx.waitForVisible(page.getByRole("textbox", { name: /^Message /i }).first(), {
      label: "the composer",
    });
    await ctx.settle(500);

    const palette = page.getByRole("dialog", { name: /command palette/i });
    const openCommandPalette = readOpenCommandPalette();
    // A request made before the shell has mounted the palette is dropped, so ask until it opens.
    await ctx.waitUntil("the command palette to open", () => {
      openCommandPalette({});
      return palette.elements().length > 0;
    });
    const search = palette.getByRole("combobox");
    await ctx.waitForVisible(search, { label: "the command palette search box" });

    await userEvent.fill(search, QUERY);
    for (const title of MATCHING_TITLES) {
      await ctx.waitForVisible(page.getByRole("option", { name: title }).first(), {
        label: `the "${title}" result`,
      });
    }
    // Filtering is asynchronous: the frame is only honest once the unrelated rows are gone.
    for (const title of UNRELATED_TITLES) {
      await ctx.waitUntil(
        `"${title}" to be filtered out of the results`,
        () => page.getByRole("option", { name: title }).elements().length === 0,
      );
    }
    // A message search still in flight shows a status line in the footer. Waiting it out is
    // best-effort: a search that never settles shows the same line on every run, which is stable.
    await ctx
      .waitUntil(
        "the message search to finish",
        () => !(document.body.textContent ?? "").includes("Searching messages"),
        { timeoutMs: 5_000 },
      )
      .catch(() => undefined);
    await ctx.settle(600);

    await ctx.capture("palette-open", {
      title: "Command palette with filtered search results",
    });
  },
};
