// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.
import * as Stream from "effect/Stream";
import { page, userEvent } from "vite-plus/test/browser";
import { answerRpc, ENVIRONMENT_ID } from "../../../../test/fakeEnvironment";
import {
  fakeProfile,
  fakeProfileServer,
  fakeWorkstreams,
} from "../../sidebarProfiles/fakeProfiles.test-support";
import { selectSidebarProfile } from "../../sidebarProfiles/state";
import { threadPath } from "../kit/envAdapter";
import type { VisualScene, VisualSceneContext } from "../kit/sdk";

const threadId = "composer-workstream-review";
const studioWorkstreams = [
  { id: "design", name: "Design system", threads: [] },
  { id: "release", name: "Spring release", threads: [] },
  { id: "platform", name: "Desktop platform stability and long-running maintenance", threads: [] },
  { id: "accessibility", name: "Accessibility review", threads: [] },
  { id: "adoption", name: "Adoption dashboard", threads: [] },
  { id: "billing", name: "Billing settings", threads: [] },
  { id: "docs", name: "Documentation", threads: [] },
  { id: "first-run", name: "First-run experience", threads: [] },
  { id: "notifications", name: "Notifications", threads: [] },
  { id: "onboarding", name: "Onboarding checklist", threads: [] },
  { id: "performance", name: "Performance metrics", threads: [] },
  { id: "projects", name: "Project setup", threads: [] },
  { id: "research", name: "Research library", threads: [] },
  { id: "web", name: "Web integration", threads: [] },
];
const workstreams = [
  ...studioWorkstreams,
  { id: "garden", name: "Garden plans", threads: [] },
  { id: "notes", name: "Reading notes", threads: [] },
];

async function capturePicker(
  ctx: VisualSceneContext,
  key: string,
  title: string,
  openedUp: boolean,
) {
  const trigger = page.getByRole("button", {
    name: openedUp ? "Workstream for thread" : "Workstream for new thread",
    exact: true,
  });
  await ctx.waitForVisible(trigger, { label: "the composer Workstream button" });
  await userEvent.click(trigger);
  const options = "[data-composer-workstream-options]";
  const column = await ctx.waitForVisible(
    ctx.side === "before" ? `${options}, [data-slot="menu-popup"]` : options,
    { label: "the Workstream list" },
  );
  await ctx.settle();
  if (column.matches(options)) {
    const actual = column.getBoundingClientRect();
    const anchor = trigger.element().getBoundingClientRect();
    if (Math.abs(actual.left - anchor.left) > 2) {
      throw new Error(`Workstream column starts at ${actual.left}, trigger at ${anchor.left}.`);
    }
    if (openedUp && actual.bottom > anchor.top) {
      throw new Error(
        `Workstream column bottom ${actual.bottom} is below the trigger ${anchor.top}.`,
      );
    }
    if (!openedUp && actual.top < anchor.bottom) {
      throw new Error(`Workstream column top ${actual.top} is above the trigger ${anchor.bottom}.`);
    }
    const profiles = document.querySelector("[data-composer-workstream-profiles]");
    if (profiles?.getAttribute("data-layout") !== (key === "narrow" ? "rail" : "column")) {
      throw new Error(
        `Expected ${key} profile layout, saw ${profiles?.getAttribute("data-layout")}.`,
      );
    }
    const x = anchor.left + Math.min(12, anchor.width / 2);
    for (let y = actual.top + 1; y < actual.bottom; y += 2) {
      if (profiles?.contains(document.elementFromPoint(x, y))) {
        throw new Error(`The vertical path from the button hits a profile at (${x}, ${y}).`);
      }
    }
    const unassigned = await ctx.waitForVisible(page.getByRole("option", { name: "Unassigned" }), {
      label: "the Unassigned choice",
    });
    const pinned = unassigned.getBoundingClientRect();
    if (
      !unassigned.contains(
        document.elementFromPoint(pinned.left + 12, pinned.top + pinned.height / 2),
      )
    ) {
      throw new Error("Unassigned is clipped with 14 Workstreams.");
    }
  }
  await ctx.capture(key, { title });
  await userEvent.keyboard("{Escape}");
}

export const composerWorkstreamPicker: VisualScene = {
  id: "composerWorkstreamPicker",
  title: "Composer Workstream picker",
  async run(ctx) {
    await ctx.prepare({ width: 1280, height: 800 });
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      profiles: [
        {
          ...fakeProfile("studio", "Studio", "a"),
          icon: { kind: "lucide", name: "panels-top-left" },
        },
        { ...fakeProfile("home", "Home", "b"), icon: { kind: "lucide", name: "house" } },
        {
          ...fakeProfile("learning", "Learning", "c"),
          icon: { kind: "lucide", name: "book-open" },
        },
      ],
      workstreams: {
        ...Object.fromEntries(studioWorkstreams.map(({ id }) => [id, "studio"])),
        garden: "home",
        notes: "learning",
      },
      threads: { [threadId]: "studio" },
    });
    using _profiles = answerRpc("sidebarProfiles.subscribe", server.subscribe);
    using _workstreams = answerRpc("workstreamsPersonal.subscribe", () =>
      Stream.concat(Stream.succeed(fakeWorkstreams(ENVIRONMENT_ID, workstreams)), Stream.never),
    );
    using _selection = { [Symbol.dispose]: () => selectSidebarProfile(null) };
    selectSidebarProfile("studio");
    const app = await ctx.mountApp({
      route: null,
      projects: [{ key: "studio", title: "Studio" }],
      threads: [
        {
          id: threadId,
          title: "Review release readiness",
          exchanges: [
            {
              user: "What should we check before release?",
              assistant: "Review the design system and confirm the web platform checks.",
            },
          ],
        },
      ],
      serverCapabilities: { sidebarProfiles: { version: 2 }, workstreamsPersonal: { version: 1 } },
    });
    await ctx.waitForVisible(page.getByRole("button", { name: "Show Studio", pressed: true }), {
      label: "the Studio profile",
    });
    await capturePicker(ctx, "wide", "Draft Workstream picker, wide window", false);
    if (ctx.theme === "light") return;

    const sidebarToggle = page.getByRole("button", { name: "Toggle Sidebar", pressed: true });
    if (sidebarToggle.query()) await userEvent.click(sidebarToggle);
    await ctx.prepare({ width: 670, height: 760 });
    await capturePicker(ctx, "narrow", "Draft Workstream picker, narrow window", false);

    await ctx.prepare({ width: 1280, height: 720 });
    app.router.history.push(threadPath(threadId));
    await capturePicker(ctx, "upward", "Thread Workstream picker opened above its button", true);
  },
};
