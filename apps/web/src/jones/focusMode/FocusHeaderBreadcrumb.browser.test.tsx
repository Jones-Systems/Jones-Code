/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { ChatHeader } from "../../components/chat/ChatHeader";
import { TooltipProvider } from "../../components/ui/tooltip";
import { render } from "../../../test/render";
import type { HostStatusDisplay } from "../hostStatus/ResponsiveHostStatusPills";
import { ResponsiveHostStatusPills } from "../hostStatus/ResponsiveHostStatusPills";
import "./focusShell.css";

const hostStatusMode = vi.hoisted(() => ({ current: "pills" as "pills" | "unavailable" }));

const SAMPLE_HOSTS: HostStatusDisplay[] = ["VPS", "Test", "Mini", "Laptop"].map((name, index) => ({
  id: ["vps", "test", "mini", "home"][index]!,
  name,
  label: `${name}: CPU 16%`,
  metrics: {
    cpu: "16%",
    ram: index > 1 ? "0.0 MB/s" : "42 GB",
    health: "healthy",
    cpuHealth: "healthy",
    ramHealth: "healthy",
    tooltipLines: ["CPU 16% of total cores"],
  },
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../hostStatus/GlobalHostStatusIndicators"), () => ({
  GlobalHostStatusIndicators: () =>
    hostStatusMode.current === "pills" ? (
      <ResponsiveHostStatusPills hosts={SAMPLE_HOSTS} />
    ) : (
      <span role="status" className="shrink-0 text-xs text-muted-foreground">
        Host status unavailable
      </span>
    ),
}));

const PROJECT: EnvironmentProject = {
  environmentId: EnvironmentId.make("env-1"),
  id: ProjectId.make("proj-1"),
  title: "Jones-Code",
  workspaceRoot: "/Users/example/Projects/Jones-Code",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function renderFocusHeader(options: {
  readonly width: number;
  readonly title: string;
  readonly isServerThread: boolean;
  readonly hostStatus: "pills" | "unavailable";
}) {
  hostStatusMode.current = options.hostStatus;
  return render(
    <TooltipProvider>
      <div data-focus-mode="active" style={{ width: `${options.width}px` }}>
        <header data-chat-header className="flex h-12 items-center px-4">
          <div
            data-workspace-titlebar-controls
            className="pointer-events-none fixed right-3 top-0 flex h-12 items-center gap-1"
          >
            <button type="button" className="size-7">
              Focus
            </button>
          </div>
          <ChatHeader
            activeThreadEnvironmentId={PROJECT.environmentId}
            activeThreadId={ThreadId.make("thread-1")}
            activeThreadTitle={options.title}
            isServerThread={options.isServerThread}
            activeProject={PROJECT}
            originTitle={null}
            originDescription={null}
            onOpenOrigin={() => {}}
            rightPanelOpen={false}
            onNewThreadInProject={() => {}}
          />
        </header>
      </div>
    </TooltipProvider>,
    { router: "/" },
  );
}

const projectText = () =>
  document.querySelector<HTMLElement>(
    '[data-chat-header] nav li:first-child [data-slot="workspace-breadcrumb-text"] > span',
  );
const threadText = () =>
  document.querySelector<HTMLElement>(
    '[data-chat-header] nav [aria-current="page"] [data-slot="workspace-breadcrumb-text"]',
  );

describe("Focus Mode header breadcrumb sizing", () => {
  it("keeps Jones-Code untruncated for New thread in wide Focus Mode without adding dead air", async () => {
    await page.viewport(1440, 900);
    await using _screen = await renderFocusHeader({
      width: 960,
      title: "New thread",
      isServerThread: false,
      hostStatus: "pills",
    });

    await expect.poll(() => projectText()?.textContent).toBe("Jones-Code");
    await expect.poll(() => threadText()?.textContent).toBe("New thread");

    const project = projectText()!;
    const thread = threadText()!;
    const nav = document.querySelector<HTMLElement>("[data-chat-header] nav")!;
    const hostGroup = document.querySelector<HTMLElement>('[aria-label="Host status"]')!;
    const controls = document.querySelector<HTMLElement>("[data-workspace-titlebar-controls]")!;

    expect(controls.getBoundingClientRect().width).toBeGreaterThanOrEqual(28);
    expect(project.scrollWidth).toBeLessThanOrEqual(project.clientWidth);
    expect(thread.scrollWidth).toBeLessThanOrEqual(thread.clientWidth);
    // Host status sits directly next to "New thread" rather than after an artificial 8rem min-width gap.
    const gapAfterThread =
      hostGroup.getBoundingClientRect().left - thread.getBoundingClientRect().right;
    expect(gapAfterThread).toBeLessThan(32);
    expect(nav.getBoundingClientRect().width).toBeLessThan(260);
  });

  it("keeps Jones-Code untruncated for a very long thread title in wide Focus Mode", async () => {
    await page.viewport(1440, 900);
    await using _screen = await renderFocusHeader({
      width: 560,
      title:
        "Investigate and fix settings page persistence and Focus Mode breadcrumb layout across viewports",
      isServerThread: true,
      hostStatus: "pills",
    });

    await expect.poll(() => projectText()?.textContent).toBe("Jones-Code");
    const project = projectText()!;
    const thread = threadText()!;
    expect(project.scrollWidth).toBeLessThanOrEqual(project.clientWidth);
    expect(thread.clientWidth).toBeGreaterThan(200);
  });

  it("prioritizes the active thread title over the project crumb in a tight Focus Mode header", async () => {
    await page.viewport(1440, 900);
    await using _screen = await renderFocusHeader({
      width: 240,
      title: "Thread Alpha",
      isServerThread: true,
      hostStatus: "unavailable",
    });

    await expect.poll(() => threadText()?.textContent).toBe("Thread Alpha");
    const thread = threadText()!;
    expect(thread.scrollWidth).toBeLessThanOrEqual(thread.clientWidth);

    thread.style.letterSpacing = "0.1em";
    expect(thread.scrollWidth).toBeLessThanOrEqual(thread.clientWidth);
    thread.style.removeProperty("letter-spacing");
  });
});
