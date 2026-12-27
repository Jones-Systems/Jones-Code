// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.
import { page, userEvent } from "vite-plus/test/browser";
import { answerRpc, ENVIRONMENT_ID } from "../../../../test/fakeEnvironment";
import { fakeProfile, fakeProfileServer } from "../../sidebarProfiles/fakeProfiles.test-support";
import { selectSidebarProfile } from "../../sidebarProfiles/state";
import type { VisualScene } from "../kit/sdk";

const PROFILES = [
  {
    ...fakeProfile("system", "System", "b"),
    color: "#38A4F0",
    icon: { kind: "lucide", name: "bot" },
  },
  {
    ...fakeProfile("personal", "Personal", "c"),
    color: "#22C55E",
    icon: { kind: "lucide", name: "tree-deciduous" },
  },
  {
    ...fakeProfile("mobile", "Mobile Apps", "d"),
    color: "#9961EC",
    icon: { kind: "lucide", name: "smartphone" },
  },
  {
    ...fakeProfile("other", "Other", "e"),
    color: "#E5A11A",
    icon: { kind: "lucide", name: "circle-question-mark" },
  },
  fakeProfile("reading", "Reading", "f"),
] as const;

export const sidebarProfileIcons: VisualScene = {
  id: "sidebarProfileIcons",
  title: "Sidebar profile icons",
  async run(ctx) {
    await ctx.prepare({ width: 1280, height: 720, theme: ctx.theme });
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      profiles: PROFILES,
      threads: {
        "profile-system": "system",
        "profile-personal": "personal",
        "profile-mobile": "mobile",
      },
    });
    using _subscribe = answerRpc("sidebarProfiles.subscribe", server.subscribe);
    using _put = answerRpc("sidebarProfiles.put", server.put);
    selectSidebarProfile("system");
    await ctx.mountApp({
      route: { threadId: "profile-system" },
      threads: [
        { id: "profile-system", title: "Review the service status", exchanges: [] },
        { id: "profile-personal", title: "Choose a planting date", exchanges: [], state: "input" },
        {
          id: "profile-mobile",
          title: "Check the release notes",
          exchanges: [{ user: "Check the release notes.", assistant: "The notes are ready." }],
          state: "done",
        },
      ],
      serverCapabilities: { sidebarProfiles: { version: 2 } },
    });

    const selected = page.getByRole("button", { name: "Show System", exact: true, pressed: true });
    await ctx.waitForVisible(selected, { label: "the System profile" });
    await ctx.waitForVisible('[data-profile-mark="input"]', { label: "an input dot" });
    await ctx.waitForVisible('[data-profile-mark="done"]', { label: "a completed dot" });
    if (ctx.side === "after") {
      for (const profile of PROFILES) {
        if ("icon" in profile && profile.icon?.kind === "lucide")
          await ctx.waitForVisible(`[data-sidebar-profile-bar] svg.lucide-${profile.icon.name}`, {
            label: profile.name,
          });
      }
    }
    await ctx.settle();
    await ctx.capture("circles", {
      title: "Profile circles with a selection and status dots",
      selector: "[data-sidebar-profile-bar]",
    });

    await userEvent.dblClick(selected);
    await ctx.waitForVisible(page.getByRole("textbox", { name: "Profile name" }), {
      label: "the profile editor",
    });
    if (ctx.side === "after") {
      await userEvent.click(page.getByRole("button", { name: "Choose profile icon" }));
      await ctx.waitForVisible(page.getByRole("searchbox", { name: "Search Lucide icons" }), {
        label: "the icon picker",
      });
    }
    await ctx.settle();
    await ctx.capture("editor", { title: "Profile editor and icon picker when available" });
  },
};
