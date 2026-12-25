// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.

// The "New Workstream" form in the sidebar, at its usual width and at the narrowest supported one,
// with each of its pickers open.
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { page, userEvent } from "vite-plus/test/browser";
import { answerRpc, ENVIRONMENT_ID } from "../../../../test/fakeEnvironment";
import {
  fakeProfile,
  fakeProfileServer,
  fakeWorkstreams,
} from "../../sidebarProfiles/fakeProfiles.test-support";
import { selectSidebarProfile } from "../../sidebarProfiles/state";
import type { VisualScene } from "../kit/sdk";

const LONG = fakeProfile("volunteering", "Volunteering and neighborhood events", "a2");
const LONG_PROJECT = "neighborhood-volunteering-events-and-newsletter-archive";
const PROFILES = [fakeProfile("work", "Work", "a0"), fakeProfile("personal", "Personal", "a1")];

const profilePicker = () => page.getByRole("button", { name: /^Profile for new Workstream/ });
const iconPicker = () => page.getByRole("combobox", { name: "Icon", exact: true });

function setSidebarWidth(width: number) {
  const wrapper = document
    .querySelector('[data-slot="sidebar"]')!
    .closest<HTMLElement>('[style*="--sidebar-width"]')!;
  wrapper.style.setProperty("--sidebar-width", `${width}px`);
}

export const workstreamCreate: VisualScene = {
  id: "workstreamCreate",
  title: "New Workstream form",
  async run(ctx) {
    await ctx.prepare({ width: 900, height: 480, theme: ctx.theme });
    const server = fakeProfileServer(ENVIRONMENT_ID, {
      profiles: [...PROFILES, LONG],
      workstreams: { release: "work" },
    });
    using _subscribe = answerRpc("sidebarProfiles.subscribe", server.subscribe);
    using _put = answerRpc("sidebarProfiles.put", server.put);
    using _workstreams = answerRpc("workstreamsPersonal.subscribe", () =>
      Stream.concat(
        Stream.succeed({
          ...fakeWorkstreams(ENVIRONMENT_ID, [
            { id: "release", name: "Spring release", threads: [] },
          ]),
          supportsNameIcons: true,
        }),
        Stream.never,
      ),
    );
    selectSidebarProfile("work");
    await ctx.mountApp({
      projects: ["garden-planner", "recipe-box", LONG_PROJECT].map((title) => ({
        key: title,
        title,
      })),
      threads: [],
      route: null,
      serverCapabilities: {
        workstreamsPersonal: { version: 1 },
        sidebarProfiles: { version: 1 },
      },
    });
    await ctx.waitForVisible(page.getByText("Spring release").first(), { label: "a Workstream" });
    await userEvent.click(page.getByRole("button", { name: "New Workstream" }));
    const name = page.getByRole("textbox", { name: "Workstream name" });
    await ctx.waitForVisible(name, { label: "the form" });
    const absentOnBaseReason = "The form has no profile picker.";

    setSidebarWidth(300);
    await ctx.settle();
    await ctx.captureAnchored("wide", {
      title: "New Workstream form, 300 px sidebar",
      anchor: iconPicker(),
      target: profilePicker(),
      absentOnBaseReason,
    });

    await userEvent.click(iconPicker());
    await ctx.waitForVisible(page.getByRole("option").first(), { label: "the icon list" });
    await ctx.settle();
    await ctx.capture("icon-list", { title: "Icon picker open, 300 px sidebar" });
    await userEvent.click(page.getByRole("option", { name: "recipe-box" }));
    await userEvent.fill(name, "Holiday menus");

    await ctx.captureWhenPresent("profile-list", {
      title: "Profile picker open, 300 px sidebar",
      target: profilePicker(),
      absentOnBaseReason,
      actAndCapture: async () => {
        await userEvent.click(profilePicker());
        const choice = page.getByRole("menuitemradio", { name: LONG.name });
        await ctx.waitForVisible(choice, { label: "the profile list" });
        await ctx.settle();
      },
    });
    if (profilePicker().query())
      await userEvent.click(page.getByRole("menuitemradio", { name: LONG.name }));

    setSidebarWidth(240);
    await ctx.settle();
    await ctx.captureAnchored("narrow", {
      title: "Icon and a long profile name, 240 px sidebar",
      anchor: iconPicker(),
      target: profilePicker(),
      absentOnBaseReason,
    });

    await ctx.captureWhenPresent("profile-list-narrow", {
      title: "Profile picker open, 240 px sidebar",
      target: profilePicker(),
      absentOnBaseReason,
      actAndCapture: async () => {
        await userEvent.click(profilePicker());
        const choice = page.getByRole("menuitemradio", { name: LONG.name });
        await ctx.waitForVisible(choice, { label: "the profile list" });
        await ctx.settle();
      },
    });
    await userEvent.keyboard("{Escape}");
    await userEvent.click(iconPicker());
    await ctx.waitForVisible(page.getByRole("option").first(), { label: "the icon list" });
    await ctx.settle();
    await ctx.capture("icon-list-narrow", { title: "Icon picker open, 240 px sidebar" });
    await userEvent.keyboard("{Escape}");

    await Effect.runPromise(
      server.put({
        profiles: server.snapshot().profiles.map((profile) => ({
          ...profile,
          rev: profile.rev + 1,
          deletedAt: profile.updatedAt,
        })),
        memberships: [],
      }),
    );
    await ctx.waitUntil("the profiles to go away", () => profilePicker().query() === null);
    await ctx.settle();
    await ctx.capture("no-profiles", { title: "Without profiles, 240 px sidebar" });
    selectSidebarProfile(null);
  },
};
