// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.
import { page, userEvent } from "vite-plus/test/browser";
import { ENVIRONMENT_ID } from "../../../../test/fakeEnvironment";
import type { VisualScene } from "../kit/sdk";

const fix = "8bd40a53".repeat(5);
const previous = "ade9b123".repeat(5);
const changes = [
  "Keep the selected workspace after a restart",
  "Show the current build while checking for updates",
  "Keep draft text when switching threads",
  "Restore the sidebar filter",
  "Make long project names easier to read",
  "Show download progress on slow connections",
  "Keep keyboard focus in the search field",
  "Remember the last open file",
  "Show the reason an update paused",
  "Open links in the selected browser",
].map((title, index) => ({
  number: 342 - index,
  title,
  sha: index === 1 ? fix : (342 - index).toString(16).padStart(40, "0"),
}));

export const installChange: VisualScene = {
  id: "installChange",
  title: "Check a change on the Install page",
  async run(ctx) {
    await ctx.prepare({ width: 1280, height: 900 });

    const app = await ctx.mountApp({
      route: null,
      threads: [],
      http: async (path, fallback, query) => {
        switch (path) {
          case "/api/jones-updates/machine-builds":
            return Response.json({
              environmentId: ENVIRONMENT_ID,
              installed: fix,
              server: { version: "0.1.17", sha: previous },
              desktop: { version: "0.1.18", sha: fix },
            });
          case "/api/jones-updates/changes":
            return Response.json({
              status: "ok",
              changes:
                query.get("ref") === "recent"
                  ? changes
                  : changes.filter((change) => query.get("ref") === "pr-" + change.number),
            });
          case "/api/jones-updates/source-relation":
            return Response.json({
              repository: "Jones-Systems/Jones-Code",
              base: query.get("base"),
              head: query.get("head"),
              relation:
                changes.findIndex((change) => change.sha === query.get("head")) < 2
                  ? "ahead"
                  : "behind",
              observedAt: "2026-03-17T19:12:28.000Z",
            });
          default:
            return fallback();
        }
      },
    });
    await ctx.waitForVisible('[data-slot="sidebar-inner"]', { label: "the workspace" });
    await app.router.navigate({ to: "/install-status" });
    const anchor = "[data-install-status-page]";
    await ctx.waitForVisible(anchor, { label: "Install status" });
    const target = "[data-change-check] [role=status] [data-tone=warning]";
    if (ctx.side === "after") {
      await ctx.waitForVisible(page.getByText(/Open links in the selected browser/), {
        label: "ten recent merges",
      });
      const input = page.getByRole("textbox", { name: "Check a pull request or commit" });
      await input.fill("#341");
      await userEvent.click(page.getByRole("button", { name: "Check", exact: true }));
      await ctx.waitForVisible(target, { label: "server waiting for restart" });
      await ctx.waitForVisible("[data-change-check] [role=status] [data-tone=success]", {
        label: "desktop running",
      });
    }
    const capture = async (key: string, title: string) => {
      await ctx.settle();
      await ctx.captureAnchored(key, {
        title,
        anchor,
        target,
        absentOnBaseReason: "Install status has no change lookup.",
      });
    };
    await capture("desktop", "Install status on desktop");
    if (ctx.theme === "light") {
      await ctx.prepare({ width: 390, height: 844 });
      await capture("phone", "Install status at phone width");
    }
  },
};
