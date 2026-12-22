import { act, render as renderTest, type Screen } from "../../../test/render";

import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { makeThreadFixture } from "../../test-fixtures";
import { ThreadStatusFilterPill } from "./ThreadStatusFilterPill";
import {
  THREAD_STATUS_FILTER_SESSION_KEY,
  readSessionThreadStatusFilter,
  useThreadStatusFilter,
} from "./useThreadStatusFilter";
import "~/index.css";

const idle = makeThreadFixture({ id: ThreadId.make("idle"), title: "Idle", runtime: null });
const working = makeThreadFixture({
  id: ThreadId.make("working"),
  title: "Working",
  runtime: {
    status: "running",
    providerName: "Codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    activeRunId: null,
    lastError: null,
    updatedAt: "2026-10-17T12:00:00.000Z",
  },
});
const input = makeThreadFixture({
  id: ThreadId.make("input"),
  title: "Input",
  hasPendingUserInput: true,
});
const done = makeThreadFixture({
  id: ThreadId.make("done"),
  title: "Done",
  runtime: null,
  lastVisitedAt: "2026-10-17T11:00:00.000Z",
  latestRun: {
    runId: "run" as never,
    status: "completed",
    assistantMessageId: null,
    requestedAt: "2026-10-17T11:00:00.000Z",
    startedAt: "2026-10-17T11:00:00.000Z",
    completedAt: "2026-10-17T12:00:00.000Z",
  },
});
let root: Screen;
let container: HTMLDivElement;
function Fixture({
  layout,
  rows = [working, input, done, idle],
  active = idle,
}: {
  layout: "current" | "legacy";
  active?: ReturnType<typeof makeThreadFixture>;
  rows?: ReturnType<typeof makeThreadFixture>[];
}) {
  const state = useThreadStatusFilter(
    rows,
    layout,
    undefined,
    scopedThreadKey(scopeThreadRef(active.environmentId, active.id)),
  );
  return (
    <>
      <ThreadStatusFilterPill
        counts={state.counts}
        filter={state.statusFilter}
        onCycle={state.cycleStatusFilter}
        onHideWorking={state.hideWorkingThreads}
        onRecent={state.showRecentThreads}
      />
      <ul>
        {state.threads.map((row) => (
          <li key={row.id}>{row.title}</li>
        ))}
      </ul>
    </>
  );
}
const button = () => container.querySelector("button")!;
const titles = () => [...container.querySelectorAll("li")].map((row) => row.textContent);
const clickAt = async (timeStamp: number) =>
  await act(async () => {
    const event = new MouseEvent("click", { bubbles: true, detail: 1 });
    Object.defineProperty(event, "timeStamp", { value: timeStamp });
    button().dispatchEvent(event);
  });
async function setupTest(): Promise<AsyncDisposable> {
  let initialized = false;
  let ownedContainer: HTMLDivElement | undefined;
  async function cleanup() {
    const screen = initialized ? root : undefined;
    try {
      await act(async () => screen?.unmount());
    } finally {
      try {
        await screen?.[Symbol.asyncDispose]();
      } finally {
        ownedContainer?.remove();
        window.sessionStorage.removeItem(THREAD_STATUS_FILTER_SESSION_KEY);
        vi.unstubAllGlobals();
      }
    }
  }
  try {
    window.sessionStorage.removeItem(THREAD_STATUS_FILTER_SESSION_KEY);
    ownedContainer = container = document.createElement("div");
    document.body.append(container);
    root = await renderTest(null, { container: container, router: false });
    initialized = true;

    return { [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

describe.each(["current", "legacy"] as const)("%s status shortcut", (layout) => {
  it("applies the first click immediately, hides working on double click, shows recent on triple click, consumes a fourth click and resets", async () => {
    await using _fixture = await setupTest();
    const pinnedDone = { ...done, pinnedAt: "2026-10-17T11:30:00.000Z" };
    const pinnedIdle = { ...idle, pinnedAt: "2026-10-17T11:20:00.000Z" };
    const rows = [working, input, pinnedDone, pinnedIdle];
    await act(async () => await root.rerender(<Fixture layout={layout} rows={rows} />));
    const target = button();
    const bounds = target.getBoundingClientRect();
    expect(getComputedStyle(target).cursor).toBe("pointer");
    for (const segment of target.querySelectorAll("span"))
      expect(getComputedStyle(segment).cursor).toBe("pointer");
    await clickAt(1000);
    expect(titles()).toEqual(["Working"]);
    await clickAt(1250);
    expect(titles()).toEqual(["Input", "Done", "Idle"]);
    expect(button()).toBe(target);
    expect(target.getBoundingClientRect().toJSON()).toEqual(bounds.toJSON());
    expect(target.getAttribute("aria-label")).toContain(
      "1 working, 1 needs input, 1 done. Showing Hide working.",
    );
    const workingNumber = [...target.querySelectorAll("span")].find((node) =>
      node.classList.contains("line-through"),
    )!;
    expect(getComputedStyle(workingNumber).textDecorationLine).toContain("line-through");
    await clickAt(1400);
    expect(titles()).toEqual(["Working", "Input", "Done", "Idle"]);
    expect(target.textContent).toBe("Recent");
    expect(target.getAttribute("aria-label")).toContain(
      "1 working, 1 needs input, 1 done. Showing recent. Next: all threads.",
    );
    await clickAt(1500);
    expect(target.textContent).toBe("Recent");
    expect(window.sessionStorage.getItem(THREAD_STATUS_FILTER_SESSION_KEY)).toBe('"recent"');
    await clickAt(1751);
    expect(titles()).toEqual(["Working", "Input", "Done", "Idle"]);
    expect(target.getAttribute("aria-label")).toContain("Showing all threads.");
  });
  it("counts Waiting on the first click, hides it on double click, and restores roster order", async () => {
    await using _fixture = await setupTest();
    const waiting = makeThreadFixture({
      ...done,
      id: ThreadId.make("waiting"),
      title: "Waiting",
      runtime: { ...working.runtime!, status: "idle" },
      pendingBackgroundTasks: [{ taskId: "monitor", kind: "monitor" }],
    });
    const approval = makeThreadFixture({
      ...waiting,
      id: ThreadId.make("approval"),
      title: "Approval",
      hasPendingApprovals: true,
    });
    const waitingInput = {
      ...waiting,
      ...input,
      runtime: waiting.runtime,
      pendingBackgroundTasks: waiting.pendingBackgroundTasks,
    };
    const rows = [done, waiting, approval, idle, working, waitingInput];
    await act(async () => await root.rerender(<Fixture layout={layout} rows={rows} />));
    await clickAt(1000);
    expect(titles()).toEqual(["Waiting", "Working"]);
    expect(button().getAttribute("aria-label")).toContain(
      "2 working, 2 needs input, 1 done. Showing working.",
    );
    await clickAt(1200);
    expect(titles()).toEqual(["Done", "Approval", "Idle", "Input"]);
    await clickAt(1501);
    expect(titles()).toEqual(rows.map((row) => row.title));
    expect(button().getAttribute("aria-label")).toContain("Showing all threads.");
  });
  it("removes the selected input row and counts down to zero when snoozed, then restores it on wake", async () => {
    await using _fixture = await setupTest();
    const question = { ...input, pendingUserInputAt: "2026-01-01T00:00:00.000Z" };
    await act(
      async () =>
        await root.rerender(<Fixture layout={layout} rows={[question]} active={question} />),
    );
    await clickAt(1000);
    await clickAt(1500);
    expect(titles()).toEqual(["Input"]);
    const snoozed = {
      ...question,
      snoozedAt: "2026-01-02T00:00:00.000Z",
      snoozedUntil: "2099-01-01T00:00:00.000Z",
    };
    await act(
      async () =>
        await root.rerender(<Fixture layout={layout} rows={[snoozed]} active={snoozed} />),
    );
    expect(titles()).toEqual([]);
    expect(button().getAttribute("aria-label")).toContain("0 needs input");
    await act(
      async () =>
        await root.rerender(<Fixture layout={layout} rows={[question]} active={question} />),
    );
    expect(titles()).toEqual(["Input"]);
    expect(button().getAttribute("aria-label")).toContain("1 needs input");
  });
  it("cycles at 251 ms even if the operating system would group the clicks", async () => {
    await using _fixture = await setupTest();
    await act(async () => await root.rerender(<Fixture layout={layout} />));
    await clickAt(1000);
    await clickAt(1251);
    expect(titles()).toEqual(["Input"]);
  });
  it("keeps Enter and Space on the ordinary cycle and breaks the pointer sequence", async () => {
    await using _fixture = await setupTest();
    await act(async () => await root.rerender(<Fixture layout={layout} />));
    await clickAt(1000);
    button().focus();
    await userEvent.keyboard("{Enter}");
    expect(titles()).toEqual(["Input"]);
    await userEvent.keyboard(" ");
    expect(titles()).toEqual(["Done"]);
    await clickAt(1100);
    expect(titles()).toEqual(["Working", "Input", "Done", "Idle"]);
  });
  it("supports P2 pinned style showing the pin accent alongside live counts", async () => {
    await using _fixture = await setupTest();
    await act(
      async () =>
        await root.rerender(
          <ThreadStatusFilterPill
            counts={{ working: 4, input: 2, done: 9 }}
            filter="pinned"
            onCycle={() => {}}
            boardAppearance={{ statusPillPinnedStyle: "counts" }}
          />,
        ),
    );
    const target = button();
    expect(target.querySelector("[data-status-pill-pinned-prefix]")).not.toBeNull();
    expect(target.querySelector("[data-status-pill-pinned-badge]")).toBeNull();
    expect(target.textContent).toBe("429");
    expect(target.querySelectorAll("[data-status-pill-dot]")).toHaveLength(3);
  });
  it("still opens a stored pinned filter", async () => {
    await using _fixture = await setupTest();
    window.sessionStorage.setItem(THREAD_STATUS_FILTER_SESSION_KEY, '"pinned"');
    const pinnedIdle = { ...idle, pinnedAt: "2026-10-17T11:20:00.000Z" };
    const pinnedWorking = { ...pinnedIdle, ...working, pinnedAt: pinnedIdle.pinnedAt };
    await act(
      async () =>
        await root.rerender(<Fixture layout={layout} rows={[input, pinnedWorking, pinnedIdle]} />),
    );
    expect(titles()).toEqual(["Working", "Idle"]);
    expect(button().textContent).toBe("Pinned");
  });
  it("persists status filter in sessionStorage and ignores unknown values", async () => {
    await using _fixture = await setupTest();
    await act(async () => await root.rerender(<Fixture layout={layout} />));
    await clickAt(1000);
    expect(titles()).toEqual(["Working"]);
    expect(window.sessionStorage.getItem(THREAD_STATUS_FILTER_SESSION_KEY)).toBe('"working"');

    // Unmount and remount to simulate a same-window reload or UI variation swap.
    await act(async () => await root.rerender(null));
    await act(async () => await root.rerender(<Fixture layout={layout} />));
    expect(titles()).toEqual(["Working"]);

    // Unknown or corrupt values from another variation fall back safely to "all".
    window.sessionStorage.setItem(THREAD_STATUS_FILTER_SESSION_KEY, '"experimental-future-mode"');
    expect(readSessionThreadStatusFilter()).toBe("all");
    window.sessionStorage.setItem(THREAD_STATUS_FILTER_SESSION_KEY, "{not-json");
    expect(readSessionThreadStatusFilter()).toBe("all");
  });
});
