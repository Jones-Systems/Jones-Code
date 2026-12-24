// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.

import { AuthAdministrativeScopes } from "@t3tools/contracts/auth";
import { UI_VARIATIONS_LIST_ROUTE } from "@t3tools/contracts/jones/uiVariations";
import {
  WORKTREE_PUBLISH_OWNER_POLICY_ROUTE,
  WORKTREE_PUBLISH_VERSION,
} from "@t3tools/contracts/jones/worktreePublish";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import { page, userEvent } from "vite-plus/test/browser";
import { answerRpc } from "../../../../test/fakeEnvironment";
import type { VisualScene } from "../kit/sdk";

const projects = [
  "Website",
  "Docs",
  "Mobile",
  "Billing",
  "Website",
  "Team tools",
  "Design",
  "Analytics",
  "Docs",
  "Release automation",
  "Support",
  "Operations",
].map((title, index) => ({ key: String(index), title }));

export const settingsAppearance: VisualScene = {
  id: "settingsAppearance",
  title: "Environment permissions and appearance",
  async run(ctx) {
    await ctx.prepare({ width: 1360, height: 900 });
    using _links = answerRpc(WS_METHODS.peerLinksList, () => Effect.succeed({ links: [] }));
    const app = await ctx.mountApp({
      route: null,
      threads: [],
      projects,
      serverCapabilities: { peerLinks: true, worktreePublishVersion: WORKTREE_PUBLISH_VERSION },
      async http(path, fallback) {
        if (path === "/api/auth/session") {
          const session = await (await fallback()).json();
          return Response.json({ ...session, scopes: AuthAdministrativeScopes });
        }
        if (path === WORKTREE_PUBLISH_OWNER_POLICY_ROUTE) {
          return Response.json({
            autoPublishEnabled: false,
            settingsRevision: 1,
            activeFences: [],
            policies: [
              {
                sessionId: "visual-peer",
                label: "Build machine",
                mode: "ask_owner",
                revision: 1,
                updatedAt: null,
                excludedProjectIds: ["project-visuals-0", "project-visuals-2", "project-visuals-6"],
              },
            ],
          });
        }
        if (path === UI_VARIATIONS_LIST_ROUTE) {
          return Response.json({
            variationsDir: "/workspace/ui-variations",
            activeVariationId: "board",
            activeCustomFrontend: null,
            variations: ["Thread board", "Compact composer and model picker"].map(
              (name, index) => ({
                id: index === 0 ? "board" : "composer",
                name,
                description:
                  index === 0
                    ? "Show project activity alongside active threads."
                    : "Group shortcuts and model options on smaller displays.",
                directory: "/workspace/ui-variations/" + index,
                createdAt: "2026-03-10T01:00:00.000Z",
                updatedAt: "2026-03-12T01:00:00.000Z",
                branch:
                  index === 0
                    ? "preview/thread-board"
                    : "preview/compact-composer-and-model-picker",
                commit: null,
                source: "Local preview",
              }),
            ),
          });
        }
        return fallback();
      },
    });
    await ctx.waitForVisible('[data-slot="sidebar-inner"]', { label: "the workspace" });
    const openVariations = async () => {
      await app.router.navigate({ to: "/settings/jones-code/appearance" });
      await ctx.waitForVisible('#ui-variations [aria-label="Available UI variations"]', {
        label: "named builds",
      });
      // Navigation can restore the previous settings scroll offset between themes.
      await ctx.settle();
      const section = await ctx.waitForVisible("#ui-variations", { label: "variations heading" });
      section.scrollIntoView({ block: "start", behavior: "instant" });
      await ctx.settle();
    };
    await openVariations();
    await ctx.capture("variations", { title: "UI variations and sidebar actions" });
    const board = await ctx.waitForVisible("#thread-board-appearance", {
      label: "thread board controls",
    });
    board.scrollIntoView({ block: "start" });
    await ctx.settle();
    await ctx.capture("board", { title: "Board controls and preview" });
    await app.router.navigate({ to: "/settings/appearance" });
    const controls = await ctx.waitForVisible("#appearance-interface", {
      label: "interface settings",
    });
    controls.scrollIntoView({ block: "start" });
    await ctx.settle();
    await ctx.capture("interface", { title: "Interface controls" });

    await app.router.navigate({ to: "/settings/connections" });
    const list = page.getByText("List", { exact: true }).first();
    await ctx.waitForVisible(list, { label: "environment list toggle" });
    await userEvent.click(list);
    const policy = await ctx.waitForVisible(
      '[aria-label="Worktree publish policy for Build machine"]',
      { label: "publish permissions" },
    );
    const summary = policy.closest("section")?.querySelector("summary");
    if (summary) summary.click();
    await ctx.waitForVisible(page.getByRole("checkbox", { name: /Website/ }).first(), {
      label: "excluded projects",
    });
    policy.closest("section")?.scrollIntoView({ block: "start" });
    await ctx.settle();
    await ctx.capture("policies", { title: "Workspace exclusions for repeated project names" });
    await ctx.prepare({ width: 440, height: 860 });
    const narrow = await ctx.waitForVisible(
      '[aria-label="Worktree publish policy for Build machine"]',
      { label: "narrow publish permissions" },
    );
    narrow.closest("section")?.scrollIntoView({ block: "start" });
    await ctx.settle();
    await ctx.capture("narrow", { title: "Publish permissions in a narrow window" });
    await openVariations();
    await ctx.capture("narrow-variations", { title: "UI variations in a narrow window" });
  },
};
