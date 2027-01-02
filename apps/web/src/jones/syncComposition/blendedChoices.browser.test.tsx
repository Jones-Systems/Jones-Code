/* oxlint-disable t3code/no-mock-soup-in-tests -- Only the environment connection is replaced; the app is real. */
import { RegistryContext } from "@effect/atom-react";
import { createMemoryHistory } from "@tanstack/react-router";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ERROR_DESK_ROUTE,
  type ErrorDeskIncident,
  type ErrorDeskRequest,
} from "@t3tools/contracts/jones/errorDesk";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  HTML_RENDER_SELECTION_SCRIPT,
  injectHtmlRenderBootstrap,
} from "@t3tools/shared/htmlRender";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import type * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { ThreadErrorBanner } from "~/components/chat/ThreadErrorBanner";
import { HtmlRenderDocument } from "~/components/files/BrowserDocumentFrame";
import "~/index.css";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "~/state/server";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  refreshFakeShell,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { AssistantSelectionToolbar } from "../../components/chat/AssistantSelectionToolbar";
import { ReportErrorButton } from "../errorDesk/ReportErrorButton";
import { fixerAction, openErrorReport, refreshErrorDesk } from "../errorDesk/errorDeskState";
import { describeIncident, stateLabel } from "../errorDesk/errorText";
import { mountApp } from "../prVisuals/kit/mountApp";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

async function openApp(path: string) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1400, 900);
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  // AppRoot brings its own router.
  const screen = await render(<AppRoot router={router} />, { router: false });
  await refreshFakeShell();
  return screen;
}

it("offers to show every environment when the Jones environment buttons hide all threads", async () => {
  const thread = threadWithHistory("filtered-thread", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: { environmentIcon: "laptop" },
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const row = page.getByTestId("sidebar-row-card").filter({ hasText: thread.id });
  const laptop = page.getByRole("button", { name: "Show Laptop threads" });
  await expect.element(row).toBeVisible();

  await userEvent.click(laptop);
  await expect.element(laptop).toHaveAttribute("aria-pressed", "false");
  await expect.element(row).not.toBeInTheDocument();
  await expect.element(page.getByText("No threads in the selected environments")).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Show all environments" }));
  await expect.element(laptop).toHaveAttribute("aria-pressed", "true");
  await expect.element(row).toBeVisible();
});

it("changes the automatic project order in General beside the Manage order link", async () => {
  using _environment = installFakeEnvironment([threadWithHistory("ordered-thread", 1)]);
  await using _app = await openApp("/settings/general");
  const order = page.getByRole("combobox", { name: "Project order" });
  await expect.element(order).toHaveTextContent("Last user message");
  await expect.element(page.getByText("Manage order")).toBeVisible();

  await userEvent.click(order);
  await userEvent.click(page.getByRole("option", { name: "Created at" }));
  await expect.element(order).toHaveTextContent("Created at");
});

const threadRef = {
  environmentId: ENVIRONMENT_ID,
  threadId: ThreadId.make("thread"),
};

function Timeline() {
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  return (
    <div ref={setViewport} className="absolute top-40 left-24 h-80 w-[640px] px-10 pt-20">
      <p data-assistant-citation-source="message">A reply long enough to drag across.</p>
      <AssistantSelectionToolbar
        viewport={viewport}
        isWorking={false}
        threadRef={threadRef}
        onCite={() => true}
        onAskInSideChat={() => true}
      />
    </div>
  );
}

it("starts the Cite actions at the line's left edge after a drag that ends far to the right", async () => {
  await page.viewport(1000, 800);
  await using screen = await render(<Timeline />);
  const source = screen.container.querySelector<HTMLElement>("[data-assistant-citation-source]")!;
  using _selection = {
    [Symbol.dispose]: () => window.getSelection()?.removeAllRanges(),
  };
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });

  const selected = new Promise((resolve) =>
    document.addEventListener("selectionchange", resolve, { once: true }),
  );
  window.getSelection()?.selectAllChildren(source);
  // The native selectionchange passes first, so only the drag places the actions.
  await selected;
  const { left, top } = source.getBoundingClientRect();
  const release = { bubbles: true, button: 0, clientX: left + 220, clientY: top + 8 };
  // A late resize from the viewport change dismisses the actions, so the drag is repeatable.
  await vi.waitFor(
    async () => {
      source.dispatchEvent(new PointerEvent("pointerdown", { ...release, isPrimary: true }));
      await expect.element(toolbar).not.toBeInTheDocument();
      source.dispatchEvent(new PointerEvent("pointerup", { ...release, isPrimary: true }));
      source.dispatchEvent(new MouseEvent("mouseup", { ...release, detail: 1 }));
      await expect.element(toolbar, { timeout: 1000 }).toBeVisible();
    },
    { timeout: 8000 },
  );

  const placed = toolbar.element().getBoundingClientRect();
  expect(placed.left).toBeCloseTo(left, 0);
  expect(placed.bottom).toBeLessThanOrEqual(top);
  await expect.element(page.getByRole("button", { name: "Ask in side chat" })).toBeVisible();
});

it("focuses the toolbar before the iframe receives the updated shortcut configuration", async () => {
  const html = injectHtmlRenderBootstrap(
    "<!doctype html><html><head></head><body><span>Loading</span></body></html>",
  ).replace(
    "<head>",
    // Register first so the bootstrap never sees the held configuration.
    `<head><script>
      window.addEventListener("message", (event) => {
        if (event.source !== parent || event.data?.method !== "t3/notifications/shortcuts") return;
        if (event.data.params.shortcuts.some((shortcut) => shortcut.key === "u")) {
          event.stopImmediatePropagation();
          return;
        }
        const text = document.querySelector("span");
        if (text?.textContent === "Loading") text.textContent = "Revenue";
      }, true);
    </script>`,
  );
  const src = URL.createObjectURL(
    new Blob([html, HTML_RENDER_SELECTION_SCRIPT], { type: "text/html" }),
  );
  using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
  const onCite = vi.fn(() => true);
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "ctrl+shift+u", command: "chat.citeSelection" },
  ]);
  const registry = AtomRegistry.make({
    initialValues: [[primaryServerKeybindingsAtom, keybindings, { skipInitialRun: true }]],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext value={registry}>
      <HtmlRenderDocument src={src} title="Chart" onCite={onCite} />
    </RegistryContext>,
  );
  const frame = screen.getByTitle("Chart");
  // The fixture makes the text selectable after the initial configuration and holds the update.
  await page.frameLocator(frame).getByText("Revenue").dblClick();
  const menu = screen.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(menu).toBeVisible();

  await userEvent.keyboard("{Control>}{Shift>}{u>}");
  try {
    await expect.element(menu).toHaveFocus();
  } finally {
    await userEvent.keyboard("{/u}{/Shift}{/Control}");
  }
  // This standalone frame has no thread citation anchor.
  await vi.waitFor(() => expect(onCite).toHaveBeenCalledExactlyOnceWith("Revenue", undefined));
});

// The Error Desk page and its report dialog.
const SEEN = "2026-12-31T12:00:00.000Z";
const incident = (over: Partial<ErrorDeskIncident> = {}): ErrorDeskIncident => ({
  incidentId: "incident-1",
  fingerprint: "fault-1",
  episode: 1,
  subsystem: "server",
  priorIncidentId: null,
  source: "thread_start",
  stage: "prepare_workspace",
  code: "checkout_drifted",
  driverOrPlatform: "codex",
  verdict: "unknown",
  state: "recorded",
  occurrenceCount: 3,
  firstSeenAt: SEEN,
  lastSeenAt: SEEN,
  prUrl: null,
  fixer: null,
  latestSummary: null,
  ...over,
});
const ERROR_DESK_PAGE = "/settings/jones-code/error-desk";

/** Answers the desk's route over the fake environment and keeps what the page asked. */
function serveDesk(answer: (request: ErrorDeskRequest) => Response | Promise<Response>) {
  const environment = installFakeEnvironment([]);
  const inner = globalThis.fetch;
  const asked: ErrorDeskRequest[] = [];
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith(ERROR_DESK_ROUTE)) return inner(input, init);
    const body = (await new Request(input, init).json()) as ErrorDeskRequest;
    asked.push(body);
    return answer(body);
  };
  return { asked, [Symbol.dispose]: () => environment[Symbol.dispose]() };
}
const incidents = (...rows: ReadonlyArray<ErrorDeskIncident>) => Response.json({ incidents: rows });

it("words every known fault plainly and keeps unknown ones readable", () => {
  const m = (text: string) => text;
  const words = (over: Partial<ErrorDeskIncident>) => describeIncident(incident(over), m as never);
  expect(words({ code: "enospc" }).title).toContain("disk was full");
  expect(words({ code: "sqlite_5" }).title).toContain("busy");
  expect(words({ code: "sqlite_11" }).title).toContain("database could not");
  expect(words({ code: "provider_sign_in_needed", verdict: "needs_owner" }).advice).toContain(
    "Sign in",
  );
  expect(words({ code: "new_code", source: "new_source", stage: "paste" }).title).toBe(
    "Something went wrong in Jones Code.",
  );
  expect(
    words({ code: "recording_stalled", source: "superwhisper", stage: "recording" }).title,
  ).toContain("did not reach the thread");
  expect(
    words({ code: "recording_folder_missing", source: "superwhisper", stage: "recording" }).title,
  ).toContain("cancelled in Superwhisper");
  expect(
    words({ code: "macos_access_missing", source: "superwhisper", verdict: "needs_owner" }).advice,
  ).toContain("System Settings");
  expect(words({ code: "new_code", verdict: "needs_owner" }).advice).toContain("needs a person");
  expect(words({ source: "manual", latestSummary: "The list froze" }).title).toBe("The list froze");
  expect(stateLabel("pr_open", m as never)).toBe("Pull request open");
  expect(stateLabel("waiting_review", m as never)).toBe("Waiting review");
  expect(
    words({ code: "no_reason", source: "provider_switch", stage: "switch_refused" }).title,
  ).toContain("could not change its provider");
});

it("offers Start fixer only when the server would take it", () => {
  const fixer = (state: string) => ({ threadId: "thread-fixer", startedAt: SEEN, state });
  expect(fixerAction(incident())).toBe("start");
  expect(fixerAction(incident({ state: "later_state", fixer: fixer("ended") }))).toBe("start");
  expect(fixerAction(incident({ fixer: fixer("starting") }))).toBe("finish");
  expect(fixerAction(incident({ state: "pr_open", fixer: fixer("active") }))).toBe("open");
  expect(fixerAction(incident({ state: "pr_open" }))).toBe("none");
  expect(fixerAction(incident({ state: "dismissed" }))).toBe("none");
  expect(fixerAction(incident({ state: "installed_watching" }))).toBe("none");
  expect(fixerAction(incident({ state: "unproven" }))).toBe("start");
  expect(fixerAction(incident({ verdict: "needs_owner" }))).toBe("person");
  const { fixer: _, ...older } = incident();
  expect(fixerAction(older)).toBe("none");
});

it("starts one fixer from a row and shows a refusal beside it", async () => {
  let refuse = true;
  let started = false;
  using desk = serveDesk((request) => {
    const row = incident(
      started ? { fixer: { threadId: "thread-fixer", startedAt: SEEN, state: "active" } } : {},
    );
    if (request.action !== "start") return incidents(row);
    if (refuse)
      return Response.json(
        { code: "no_allowance", message: "No account has usage left." },
        { status: 409 },
      );
    started = true;
    return Response.json({ incident: row });
  });
  await using _app = await openApp(ERROR_DESK_PAGE);
  await expect.element(page.getByText("Happened 3 times")).toBeVisible();
  const start = page.getByRole("button", { name: "Start fixer" });
  await userEvent.click(start);
  await expect.element(page.getByText("No account has usage left.")).toBeVisible();
  refuse = false;
  await userEvent.click(start);
  await expect.element(page.getByText("Open fixer")).toBeVisible();
  expect(desk.asked.filter(({ action }) => action === "start")).toHaveLength(2);
});

it("shows advice in place of Start fixer when a person must act", async () => {
  using _desk = serveDesk(() =>
    incidents(incident({ code: "provider_sign_in_needed", verdict: "needs_owner" })),
  );
  await using _app = await openApp(ERROR_DESK_PAGE);
  await expect.element(page.getByText(/Sign in to the provider/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Dismiss" })).toBeVisible();
  expect(page.getByRole("button", { name: "Start fixer" }).elements()).toHaveLength(0);
});

it("explains an older server, a failure and an empty list", async () => {
  let answer = () => Response.json({}, { status: 404 });
  using _desk = serveDesk(() => answer());
  await using _app = await openApp(ERROR_DESK_PAGE);
  await expect.element(page.getByText(/runs an older version/)).toBeVisible();
  answer = () =>
    Response.json(
      { code: "unavailable", message: "The Error Desk could not be read." },
      { status: 500 },
    );
  refreshErrorDesk(ENVIRONMENT_ID);
  await expect.element(page.getByText("The Error Desk could not be read.")).toBeVisible();
  answer = () => incidents();
  await userEvent.click(page.getByRole("button", { name: "Try again" }));
  await expect.element(page.getByText("No errors recorded.")).toBeVisible();
});

it("sends a report only after showing the exact text that is saved", async () => {
  using desk = serveDesk((request) =>
    request.action === "preview-report"
      ? Response.json({ preview: request.summary.replace("/home/me/secret", "[path]") })
      : request.action === "report"
        ? Response.json({ incident: incident() })
        : incidents(),
  );
  await using _app = await openApp(ERROR_DESK_PAGE);
  await expect.element(page.getByText("No errors recorded.")).toBeVisible();
  openErrorReport({ environmentId: ENVIRONMENT_ID, threadRef: null, text: "" });
  const send = page.getByRole("button", { name: "Report error", exact: true });
  await expect.element(send).toBeDisabled();
  await userEvent.fill(page.getByLabelText("What went wrong?"), "Lost /home/me/secret");
  await expect.element(page.getByText("Lost [path]")).toBeVisible();
  await userEvent.click(send);
  await expect.element(page.getByLabelText("What went wrong?")).not.toBeInTheDocument();
  expect(desk.asked.find(({ action }) => action === "report")).toMatchObject({
    summary: "Lost /home/me/secret",
  });
});

it("fills a report from a failed run's notice, but not from a usage limit", async () => {
  const threadRef = { environmentId: ENVIRONMENT_ID, threadId: ThreadId.make("failed-thread") };
  using desk = serveDesk((request) =>
    request.action === "preview-report"
      ? Response.json({ preview: request.summary })
      : request.action === "report"
        ? Response.json({ incident: incident() })
        : incidents(),
  );
  await using _app = await openApp("/settings/general");
  await expect.element(page.getByText("Manage order")).toBeVisible();
  const notice = (errorClass: "usage_limit" | null) => (
    <RegistryContext value={appAtomRegistry}>
      <ThreadErrorBanner
        error="The agent stopped early."
        errorClass={errorClass}
        onDismiss={() => {}}
        reportAction={<ReportErrorButton threadRef={threadRef} error="The agent stopped early." />}
      />
    </RegistryContext>
  );
  await using limited = await render(notice("usage_limit"));
  await expect.element(limited.getByText("The agent stopped early.")).toBeInTheDocument();
  expect(limited.getByText("Report this error").elements()).toHaveLength(0);
  await limited.rerender(notice(null));
  const report = limited.getByText("Report this error");
  await expect.element(report).toBeInTheDocument();
  // The open Settings window covers this separately mounted notice.
  (report.element() as HTMLElement).click();
  await expect
    .element(page.getByLabelText("What went wrong?"))
    .toHaveValue("The agent stopped early.");
  await userEvent.click(page.getByRole("button", { name: "Report error", exact: true }));
  await expect.element(page.getByLabelText("What went wrong?")).not.toBeInTheDocument();
  expect(desk.asked.find(({ action }) => action === "report")).toMatchObject({
    threadId: "failed-thread",
  });
});

it("resets appAtomRegistry between PR visual scenes so later scenes receive fresh live subscriptions", async () => {
  await page.viewport(1400, 900);
  // First scene runs without answering scheduledTasks.subscribe (as sidebarWorkspace does),
  // leaving an idle-TTL subscription open on the fake's default Stream.never.
  const first = await mountApp({
    theme: "dark",
    seed: {
      route: null,
      threads: [{ id: "pr-visuals-scene-one", title: "Scene one", exchanges: [] }],
    },
  });
  try {
    await expect.element(page.getByText("Scene one", { exact: true })).toBeVisible();
  } finally {
    await first.dispose();
  }

  // Second scene answers scheduledTasks.subscribe (as dispatcherMains does) and expects the
  // Mains button to appear instead of reusing the prior scene's unanswered live stream.
  let subscriptions = 0;
  using _tasks = answerRpc("scheduledTasks.subscribe", () => {
    subscriptions += 1;
    return Stream.concat(
      Stream.succeed({
        tasks: [
          {
            id: "watch-atlas",
            title: "Watch atlas",
            prompt: "Check main.",
            enabled: true,
            schedule: { type: "interval", everyMs: 600_000 },
            projectId: PROJECT_ID,
            threadId: "pr-visuals-scene-two-watch",
            sendMode: "queue",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
            createdAt: "2026-03-17T18:00:00.000Z",
            updatedAt: "2026-03-17T18:00:00.000Z",
            nextRunAt: "2026-03-17T19:18:00.000Z",
            lastRunAt: "2026-03-17T19:00:00.000Z",
            lastRunStatus: "succeeded",
            lastRunError: null,
            runCount: 1,
            gateScript: "main-status",
            mainStatus: {
              repository: "acme/atlas",
              branch: "main",
              state: "red",
              finishedAt: "2026-03-17T19:00:00.000Z",
              redSince: "2026-03-17T19:00:00.000Z",
              failure: "Server tests",
              runUrl: null,
              checkedAt: "2026-03-17T19:08:00.000Z",
            },
          },
        ],
      }),
      Stream.never,
    );
  });
  const second = await mountApp({
    theme: "dark",
    seed: {
      route: null,
      threads: [{ id: "pr-visuals-scene-two-watch", title: "Watch atlas", exchanges: [] }],
      serverCapabilities: { dispatcherSlotVersion: "jones.dispatcher-slot/v1" },
    },
  });
  try {
    await expect.element(page.getByRole("button", { name: /^Mains/ })).toBeVisible();
    expect(subscriptions).toBe(1);
  } finally {
    await second.dispose();
  }
});
