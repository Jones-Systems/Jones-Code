// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.
import * as Stream from "effect/Stream";
import { page, userEvent } from "vite-plus/test/browser";
import { resolveThreadSidebarMinimumWidth } from "~/components/threadSidebarWidth";
import { answerRpc, ENVIRONMENT_ID } from "../../../../test/fakeEnvironment";
import {
  fakeProfile,
  fakeProfileServer,
  fakeWorkstreams,
} from "../../sidebarProfiles/fakeProfiles.test-support";
import { bindSidebarProfiles, selectSidebarProfile } from "../../sidebarProfiles/state";
import type { VisualScene } from "../kit/sdk";

const sidebar = '[data-slot="sidebar"]';
const activePane = "[data-profile-pane]:not([inert])";
const workstream = (id: string) => `[data-workstream-group-slot="${id}"]`;

export const sidebarAllWorkstreams: VisualScene = {
  id: "sidebarAllWorkstreams",
  title: "All Workstreams by profile",
  async run(ctx) {
    await ctx.prepare({ width: 1120, height: 1040, theme: ctx.theme });
    const profiles = fakeProfileServer(ENVIRONMENT_ID, {
      profiles: [
        { ...fakeProfile("studio", "Studio", "a0"), icon: { kind: "lucide", name: "layers" } },
        {
          ...fakeProfile("home", "Home and neighborhood", "a1"),
          icon: { kind: "emoji", emoji: "🌿" },
        },
        fakeProfile("other", "Other", "a2"),
      ],
      workstreams: { garden: "home", launch: "studio", library: "studio" },
    });
    using _profiles = answerRpc("sidebarProfiles.subscribe", profiles.subscribe);
    using _workstreams = answerRpc("workstreamsPersonal.subscribe", () =>
      Stream.concat(
        Stream.succeed(
          fakeWorkstreams(ENVIRONMENT_ID, [
            { id: "garden", name: "Garden plans", threads: ["all-garden"] },
            { id: "launch", name: "Spring launch", threads: ["all-launch"] },
            { id: "reading", name: "Reading list", threads: ["all-reading"] },
            { id: "library", name: "Pattern library", threads: ["all-library"] },
          ]),
        ),
        Stream.never,
      ),
    );
    selectSidebarProfile(null);
    const app = await ctx.mountApp({
      route: { threadId: "all-loose" },
      threads: [
        { id: "all-loose", title: "Collect notes for Friday", exchanges: [] },
        { id: "all-launch", title: "Review the release checklist", exchanges: [] },
        { id: "all-library", title: "Audit spacing tokens", exchanges: [] },
        { id: "all-garden", title: "Choose a planting date", exchanges: [], state: "input" },
        { id: "all-reading", title: "Find the next book", exchanges: [] },
      ],
      serverCapabilities: { workstreamsPersonal: { version: 1 }, sidebarProfiles: { version: 2 } },
    });
    await using _restore = {
      async [Symbol.asyncDispose]() {
        await app.dispose();
        bindSidebarProfiles([], () => undefined);
        localStorage.removeItem(`jones.sidebar-profiles.snapshot.v1:${ENVIRONMENT_ID}`);
        localStorage.removeItem("jones:sidebar:collapsed-profile-groups");
      },
    };
    await ctx.waitForVisible(`${activePane} ${workstream("reading")}`, {
      label: "the fallback Workstream",
    });
    await ctx.waitForVisible('[data-sidebar-profile-bar] [data-profile-mark="input"]', {
      label: "the profile's input mark",
    });
    const heading = '[data-workstream-profile="home"]';
    const setWidth = (width: number) =>
      document
        .querySelector(sidebar)!
        .closest<HTMLElement>('[style*="--sidebar-width"]')!
        .style.setProperty("--sidebar-width", `${width}px`);
    const assertFlush = () => {
      const pane = document.querySelector(activePane)!;
      const bounds = (id: string) => pane.querySelector(workstream(id))!.getBoundingClientRect();
      const unassigned = bounds("");
      for (const id of ["launch", "library", "garden", "reading"]) {
        const group = bounds(id);
        if (group.left !== unassigned.left || group.width !== unassigned.width)
          throw new Error(
            `${id}: ${group.left}/${group.width}, Unassigned: ${unassigned.left}/${unassigned.width}`,
          );
      }
    };
    setWidth(256);
    if (ctx.side === "after")
      await ctx.waitForVisible(heading, { label: "the profile disclosure" });
    await ctx.settle();
    assertFlush();
    await ctx.capture("all-open", { title: "All at 256 px, groups open", selector: sidebar });
    if (ctx.theme === "light") return;

    await ctx.captureWhenPresent("needs-input", {
      title: "Closed profile shows a thread needs input",
      selector: sidebar,
      target: heading,
      absentOnBaseReason: "The base has a flat list of Workstreams.",
      actAndCapture: async () => {
        const disclosure = page.getByRole("button", { name: "Home and neighborhood", exact: true });
        await userEvent.click(disclosure);
        await disclosure.unhover();
        await ctx.waitForVisible(`${heading}[aria-expanded="false"] [data-profile-mark="input"]`, {
          label: "the closed heading's mark",
        });
        if (await ctx.isVisible(`${activePane} ${workstream("garden")}`, 50))
          throw new Error("The closed Workstream stayed visible.");
        await ctx.settle();
      },
    });
    if (document.querySelector(`${heading}[aria-expanded="false"]`)) {
      const disclosure = page.getByRole("button", { name: "Home and neighborhood", exact: true });
      await userEvent.click(disclosure);
      await disclosure.unhover();
    }
    const minimum = resolveThreadSidebarMinimumWidth(0, 16);
    setWidth(minimum);
    await ctx.settle();
    assertFlush();
    await ctx.capture("minimum-width", {
      title: `All at the ${minimum} px minimum`,
      selector: sidebar,
    });
  },
};
