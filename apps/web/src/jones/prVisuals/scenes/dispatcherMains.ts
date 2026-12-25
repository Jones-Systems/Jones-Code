// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.

// The mains icon in the sidebar's Dispatcher card: broken, its open list, the narrowest sidebar,
// a failing Dispatcher's rotate confirmation, and all green.
import type { DispatcherSlotState } from "@t3tools/contracts/jones/dispatcher";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { page, userEvent } from "vite-plus/test/browser";
import { answerRpc, PROJECT_ID } from "../../../../test/fakeEnvironment";
import type { SeedThreadState } from "../kit/envAdapter";
import type { VisualScene } from "../kit/sdk";

const minutesAgo = (minutes: number) =>
  new Date(Date.parse("2026-03-17T19:12:00.000Z") - minutes * 60_000).toISOString();

interface WatchedMain {
  readonly repository: string;
  readonly red?: { readonly failure: string; readonly minutes: number };
  readonly checkedMinutesAgo?: number;
  readonly finishedMinutesAgo?: number;
}

const watchTask = (threadId: string, main: WatchedMain) => ({
  id: `watch-${main.repository}`,
  title: `Watch ${main.repository}`,
  prompt: "Find out why main broke and report it.",
  enabled: true,
  schedule: { type: "interval", everyMs: 600_000 },
  projectId: PROJECT_ID,
  threadId,
  sendMode: "queue",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: minutesAgo(9_000),
  updatedAt: minutesAgo(9_000),
  nextRunAt: minutesAgo(-6),
  lastRunAt: main.red ? minutesAgo(main.red.minutes - 1) : null,
  lastRunStatus: main.red ? "succeeded" : "never",
  lastRunError: null,
  runCount: main.red ? 1 : 0,
  gateScript: "main-status",
  mainStatus: {
    repository: `acme/${main.repository}`,
    branch: "main",
    state: main.red ? "red" : "green",
    finishedAt: minutesAgo(main.finishedMinutesAgo ?? 12),
    redSince: main.red ? minutesAgo(main.red.minutes) : null,
    failure: main.red?.failure ?? null,
    runUrl: null,
    checkedAt: minutesAgo(main.checkedMinutesAgo ?? 4),
  },
});

// Shared by both themes: a subscription outlives the unmounted app for a while, so the second
// theme can still be reading the one the first opened.
const taskLists = Effect.runSync(
  SubscriptionRef.make<{ readonly tasks: ReadonlyArray<ReturnType<typeof watchTask>> }>({
    tasks: [],
  }),
);
const slots = Effect.runSync(SubscriptionRef.make<DispatcherSlotState | null>(null));

export const dispatcherMains: VisualScene = {
  id: "dispatcherMains",
  title: "Watched mains in the Dispatcher card",
  async run(ctx) {
    await ctx.prepare({ width: 900, height: 560, theme: ctx.theme });
    const id = (slug: string) => `mains-${slug}-${ctx.theme}`;
    const names = ["garden-planner", "recipe-box", "atlas", "beacon", "comet"];
    const tasks = (broken: boolean) => ({
      tasks: names.map((repository) =>
        watchTask(id(repository), {
          repository,
          ...(broken && repository === "garden-planner"
            ? { red: { failure: "Server tests", minutes: 12 } }
            : {}),
          ...(broken && repository === "recipe-box"
            ? { red: { failure: "Lint", minutes: 47 } }
            : {}),
          ...(broken && repository === "comet" ? { checkedMinutesAgo: 95 } : {}),
          ...(repository === "beacon" ? { finishedMinutesAgo: 185 } : {}),
        }),
      ),
    });
    const slot = (status: "ready" | "routing" | "needs_reset"): DispatcherSlotState =>
      ({
        slot: "primary",
        revision: 1,
        binding: {
          threadId: id("dispatcher"),
          projectId: PROJECT_ID,
          threadCreatedAt: minutesAgo(600),
          updatedAt: minutesAgo(600),
        },
        previousThreadId: null,
        status,
        ...(status === "needs_reset" ? { issueReason: "run_failed" } : {}),
        modelSummary: {
          providerInstanceId: "codex",
          model: "gpt-5.4",
          effort: null,
          serviceTier: null,
          fastMode: false,
        },
      }) as DispatcherSlotState;

    Effect.runSync(SubscriptionRef.set(taskLists, tasks(true)));
    Effect.runSync(SubscriptionRef.set(slots, slot("ready")));
    using _tasks = answerRpc("scheduledTasks.subscribe", () => SubscriptionRef.changes(taskLists));
    using _slots = answerRpc("jones.dispatcher.subscribe", () => SubscriptionRef.changes(slots));

    const seedThread = (slug: string, title: string, state: SeedThreadState) => ({
      id: id(slug),
      title,
      state,
      exchanges: [{ user: "Keep an eye on this.", assistant: "Watching it." }],
    });
    await ctx.mountApp({
      projects: [],
      threads: [
        seedThread("dispatcher", "Dispatcher", "idle"),
        ...names.map((name) =>
          seedThread(name, `Watch ${name}`, name === "garden-planner" ? "running" : "idle"),
        ),
      ],
      route: null,
      serverCapabilities: { dispatcherSlotVersion: "jones.dispatcher-slot/v1" },
    });
    const card = "[data-dispatcher-sidebar]";
    const mains = page.getByRole("button", { name: /^Mains/ });
    const rotate = page.getByRole("button", { name: "Start new dispatcher thread" });
    // By name: a failing Dispatcher also raises a toast, which is a dialog too.
    const popup = page.getByRole("dialog", { name: /broken|fresh Dispatcher thread/ });
    const failureStatus = page.getByText("Failure", { exact: true });
    const setSidebarWidth = (width: number) => {
      document
        .querySelector('[data-slot="sidebar"]')!
        .closest<HTMLElement>('[style*="--sidebar-width"]')!
        .style.setProperty("--sidebar-width", `${width}px`);
    };
    const closePopup = async () => {
      await userEvent.keyboard("{Escape}");
      await ctx.waitUntil("the popup to close", () => popup.query() === null);
    };
    const absentOnBaseReason = "The Dispatcher card has no mains icon.";

    await ctx.waitForVisible(card, { label: "the Dispatcher card" });
    setSidebarWidth(256);
    await ctx.settle();
    await ctx.captureAnchored("broken", {
      title: "Two broken mains, 256 px sidebar",
      anchor: card,
      target: mains,
      absentOnBaseReason,
    });
    await ctx.captureWhenPresent("list", {
      title: "The open list",
      target: mains,
      absentOnBaseReason,
      actAndCapture: async () => {
        await userEvent.click(mains);
        await ctx.waitForVisible(page.getByText("2 broken", { exact: true }), {
          label: "the list",
        });
        await ctx.settle();
      },
    });
    if (popup.query()) await closePopup();

    Effect.runSync(SubscriptionRef.set(slots, slot("routing")));
    await ctx.waitForVisible(page.getByText("Routing…"), { label: "the routing status" });
    setSidebarWidth(208);
    await ctx.settle();
    await ctx.captureAnchored("narrow", {
      title: "Routing, 208 px sidebar",
      anchor: page.getByText("Routing…"),
      target: mains,
      absentOnBaseReason,
    });
    setSidebarWidth(256);

    Effect.runSync(SubscriptionRef.set(slots, slot("needs_reset")));
    await ctx.waitForVisible(failureStatus, { label: "the failure status" });
    await ctx.captureWhenPresent("rotate-confirmation", {
      title: "Replacing a failing Dispatcher asks first",
      target: mains,
      absentOnBaseReason: "The rotate button replaced a failing Dispatcher at once.",
      actAndCapture: async () => {
        await userEvent.click(rotate);
        await ctx.waitForVisible(popup, { label: "the confirmation" });
        await ctx.settle();
      },
    });
    if (popup.query()) await closePopup();

    Effect.runSync(SubscriptionRef.set(slots, slot("ready")));
    Effect.runSync(SubscriptionRef.set(taskLists, tasks(false)));
    await ctx.waitUntil("the failure to clear", () => failureStatus.query() === null);
    await ctx.settle();
    await ctx.captureAnchored("green", {
      title: "All green",
      anchor: card,
      target: page.getByRole("button", { name: /^Mains: all 5 green/ }),
      absentOnBaseReason,
    });
  },
};
