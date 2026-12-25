/* oxlint-disable t3code/no-mock-soup-in-tests -- the header reads its identity from app-wide stores */
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { personalThreadKey } from "@t3tools/client-runtime/jones/workstreams/personal";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const env = vi.hoisted(() => "env-1") as EnvironmentId;
const state = vi.hoisted(() => ({ workstream: null as string | null }));

vi.mock(import("../../hooks/useSettings"), async (importOriginal) => ({
  ...(await importOriginal()),
  useClientSettings: ((select: (settings: { timestampFormat: string }) => unknown) =>
    select({ timestampFormat: "24-hour" })) as never,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadShell: (() => null) as never,
  useProject: (() => null) as never,
}));
vi.mock(import("../../state/workstreamsPersonal"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePersonalWorkstreams: (() => ({
    state: {
      assignmentsByThreadKey: new Map([
        [
          personalThreadKey({ environmentId: env, id: ThreadId.make("a") }),
          { workstreamId: "ws-1" },
        ],
      ]),
      workstreams:
        state.workstream === null ? [] : [{ id: "ws-1", name: state.workstream, color: null }],
    },
  })) as never,
}));

import { render, type Screen } from "../../../test/render";
import "~/index.css";
import { AttentionRequestHeader } from "./AttentionCardChrome";
import type { AttentionEntry } from "./attentionStack";

const LONG_NAME = "A workstream whose name is far longer than any card could show on one line";

/** A minute as `minuteTick` reports it, from a local wall-clock time. */
const minute = (date: Date) => date.toISOString().slice(0, 16);
const asked = new Date(2026, 11, 11, 15, 42);

function useWorkstream(name: string): Disposable {
  state.workstream = name;
  return { [Symbol.dispose]: () => void (state.workstream = null) };
}

function entry(overrides: Partial<AttentionEntry> = {}): AttentionEntry {
  return {
    kind: "input",
    key: "env-1:request-a",
    environmentId: env,
    threadId: ThreadId.make("a"),
    requestId: "request-a",
    title: "Thread a",
    projectId: ProjectId.make("project-1"),
    waitingSince: asked.toISOString(),
    ...overrides,
  } as AttentionEntry;
}

function header(props: Partial<Parameters<typeof AttentionRequestHeader>[0]> = {}, width = 448) {
  return (
    <div style={{ width }}>
      <AttentionRequestHeader
        entry={entry()}
        poppedOut={false}
        onTogglePopout={vi.fn()}
        onHide={vi.fn()}
        onMinimize={vi.fn()}
        onOpenThread={vi.fn()}
        contextToggle={<button data-slot="attention-context-toggle">Context</button>}
        {...props}
      />
    </div>
  );
}

const slot = (screen: Screen, name: string) =>
  screen.container.querySelector<HTMLElement>(`[data-slot="${name}"]`);
const box = (screen: Screen, name: string) => slot(screen, name)!.getBoundingClientRect();

it.each([448, 288])(
  "keeps workstream, Context and time on one row under the controls at %ipx, truncating the workstream",
  async (width) => {
    using _minute = vi
      .spyOn(minuteTick, "getSnapshot")
      .mockReturnValue(minute(new Date(2027, 0, 2, 9, 0)));
    using _workstream = useWorkstream(LONG_NAME);
    await using screen = await render(header({}, width));

    const details = slot(screen, "attention-header-details")!;
    expect([...details.children].map((child) => child.getAttribute("data-slot"))).toEqual([
      "attention-workstream",
      "attention-context-toggle",
      "attention-asked-at",
    ]);
    const [workstream, context, time, minimize] = [
      box(screen, "attention-workstream"),
      box(screen, "attention-context-toggle"),
      box(screen, "attention-asked-at"),
      box(screen, "attention-minimize"),
    ];
    expect(workstream.width).toBeGreaterThan(0);
    expect(workstream.right).toBeLessThanOrEqual(context.left);
    expect(context.right).toBeLessThanOrEqual(time.left);
    expect(time.right).toBeCloseTo(minimize.right, 0);
    expect(time.top).toBeGreaterThanOrEqual(minimize.bottom);

    const label = slot(screen, "attention-asked-at")!;
    expect(label.textContent).toBe("Dec 11, 2026, 15:42");
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(time.height).toBeLessThan(24);
    const name = slot(screen, "attention-workstream")!.querySelector(".truncate")!;
    expect(name.scrollWidth).toBeGreaterThan(name.clientWidth);
  },
);

it("keeps the time on the right when nothing else is on its row", async () => {
  await using screen = await render(header({ contextToggle: null }));
  expect(slot(screen, "attention-header-details")!.children).toHaveLength(1);
  expect(box(screen, "attention-asked-at").right).toBeCloseTo(
    box(screen, "attention-minimize").right,
    0,
  );
});

it.each([null, "not a date"])("shows no time when the request has %s for one", async (since) => {
  await using screen = await render(
    header({ entry: entry({ waitingSince: since }), contextToggle: null }),
  );
  expect(slot(screen, "attention-asked-at")).toBeNull();
  // The row goes away with its last item rather than leaving a gap.
  expect(getComputedStyle(slot(screen, "attention-header-details")!).display).toBe("none");
});

it("changes from the time to the date when midnight passes, and gives the full date on hover", async () => {
  let current = minute(new Date(2026, 11, 11, 23, 59));
  const listeners = new Set<() => void>();
  using _minute = vi.spyOn(minuteTick, "getSnapshot").mockImplementation(() => current);
  using _subscribe = vi.spyOn(minuteTick, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  });
  await using screen = await render(header());
  const time = slot(screen, "attention-asked-at") as HTMLTimeElement;
  expect(time.textContent).toBe("15:42");
  expect(time.dateTime).toBe(asked.toISOString());

  current = minute(new Date(2026, 11, 12, 0, 0));
  for (const listener of listeners) listener();
  await expect.poll(() => time.textContent).toBe("Dec 11, 15:42");

  await page.elementLocator(time).hover();
  await expect.element(page.getByText("Asked at 15:42, 11th December 2026")).toBeVisible();
});
