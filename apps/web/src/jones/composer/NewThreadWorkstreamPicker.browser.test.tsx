/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  personalThreadKey,
  type PersonalThreadRef,
  type PersonalWorkstreamsController,
  type PersonalWorkstreamView,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import { ComposerAttachButton } from "../../components/chat/ComposerAttachmentStrip";
import { toastManager } from "../../components/ui/toast";
import { PortalContainerContext } from "../../components/ui/portal-container";
import { WorkstreamNativeSidebar } from "../../components/workstreams/WorkstreamNativeSidebar";
import {
  DraftId,
  partializeComposerDraftStoreState,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { fakeProfile } from "../sidebarProfiles/fakeProfiles.test-support";
import {
  finishWorkstreamReferenceDrag,
  insertWorkstreamReference,
  workstreamDragType,
  workstreamReferenceDropHandlers,
  type WorkstreamReference,
} from "../workstreams/workstreamReferenceDrop";
import type { WorkstreamNameIconProject } from "../workstreams/WorkstreamNameIconPicker";
import { ComposerLayoutActions } from "./ComposerLayout";
import { ComposerWorkstreamMenu } from "./ComposerWorkstreamMenu";
import { ComposerWorkstreamStyleRow } from "./ComposerWorkstreamStyleRow";
import {
  resetComposerWorkstreamStyle,
  setComposerWorkstreamStyle,
} from "./composerWorkstreamStyle";
import { NewThreadWorkstreamPicker, ThreadWorkstreamPicker } from "./NewThreadWorkstreamPicker";

vi.mock("../../state/workstreamsPersonal", () => ({
  usePersonalWorkstreams: () => ({ state: pickerState, controller: pickerController }),
  personalWorkstreamsController: {},
}));

let mockNameIconProjects: readonly WorkstreamNameIconProject[] = [];
const mockFaviconUrls = new Map<string, string>();
const mockFaviconAtoms = new Map<string, Atom.Atom<string | null>>();
vi.mock("../../state/assets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/assets")>();
  return {
    ...actual,
    projectFaviconUrlAtom: (target: { readonly cwd: string }) => {
      const url = mockFaviconUrls.get(target.cwd);
      if (url === undefined) return actual.projectFaviconUrlAtom(target as never);
      let atom = mockFaviconAtoms.get(url);
      if (!atom) {
        atom = Atom.make(url);
        mockFaviconAtoms.set(url, atom);
      }
      return atom;
    },
  };
});
vi.mock("../workstreams/workstreamNameIconMenuImages", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../workstreams/workstreamNameIconMenuImages")>();
  return {
    ...actual,
    useWorkstreamNameIconProjects: () => mockNameIconProjects,
  };
});

const environmentId = EnvironmentId.make("picker-test-environment");
const unconfirmedEnvironmentId = EnvironmentId.make("picker-unconfirmed-environment");
const offlineEnvironmentId = EnvironmentId.make("picker-offline-environment");
const project = scopeProjectRef(environmentId, ProjectId.make("picker-test-project"));
const draftId = DraftId.make("picker-test-draft");
const mainThread: PersonalThreadRef = { environmentId, id: ThreadId.make("picker-main-thread") };
const timestamp = "2026-11-17T12:00:00.000Z";
const workstream: PersonalWorkstreamView = {
  id: "alpha",
  name: "Alpha",
  lifecycle: "active",
  color: null,
  orderKey: "a",
  createdAt: timestamp,
  updatedAt: timestamp,
};
const personalState: PersonalWorkstreamsState = {
  workstreams: [
    workstream,
    { ...workstream, id: "paused", name: "Paused", lifecycle: "paused" },
    { ...workstream, id: "closed", name: "Closed", lifecycle: "completed" },
    { ...workstream, id: "snoozed", name: "Snoozed", snoozedUntil: "2099-01-01T00:00:00.000Z" },
  ],
  environments: [
    { environmentId, status: "ready", confirmed: true, workstreamCount: 4 },
    {
      environmentId: unconfirmedEnvironmentId,
      status: "ready",
      confirmed: false,
      workstreamCount: 4,
    },
    {
      environmentId: offlineEnvironmentId,
      status: "offline",
      confirmed: true,
      workstreamCount: 4,
    },
  ],
  assignmentsByThreadKey: new Map(),
  pendingThreadKeys: new Set(),
  canCreate: true,
};

let pickerState = personalState;
const pickerController = {
  canAssign: vi.fn<PersonalWorkstreamsController["canAssign"]>(() => true),
  assign: vi.fn<PersonalWorkstreamsController["assign"]>(async () => ({
    ok: true,
    value: undefined,
  })),
  create: vi.fn<PersonalWorkstreamsController["create"]>(async ({ name }) => ({
    ok: true,
    value: { ...workstream, id: `created:${name}`, name },
  })),
  createAndAssign: vi.fn<PersonalWorkstreamsController["createAndAssign"]>(
    async (_thread, name) => ({
      ok: true,
      value: { ...workstream, id: `created:${name}`, name },
    }),
  ),
  setAlwaysShow: vi.fn<NonNullable<PersonalWorkstreamsController["setAlwaysShow"]>>(
    async (_thread, alwaysShow) => ({
      ok: true,
      value: alwaysShow,
    }),
  ),
};

function setAssignment(thread: PersonalThreadRef, workstreamId: string) {
  pickerState = {
    ...pickerState,
    assignmentsByThreadKey: new Map([
      [
        personalThreadKey(thread),
        { threadId: thread.id, workstreamId, revision: 1, updatedAt: null },
      ],
    ]),
  };
}

function resetPickerState() {
  pickerState = personalState;
  mockNameIconProjects = [];
  mockFaviconUrls.clear();
  pickerController.canAssign.mockClear().mockReturnValue(true);
  pickerController.assign.mockClear();
  pickerController.create.mockClear();
  pickerController.createAndAssign.mockClear();
  pickerController.setAlwaysShow.mockClear();
}

function enableAlwaysShow(targetEnvironmentId = environmentId) {
  pickerState = {
    ...pickerState,
    environments: pickerState.environments.map((entry) =>
      entry.environmentId === targetEnvironmentId ? { ...entry, supportsAlwaysShow: true } : entry,
    ),
    alwaysShowThreadKeys: new Set(),
  };
}

function DraftPicker({
  targetEnvironmentId = environmentId,
  disabled = false,
}: {
  targetEnvironmentId?: EnvironmentId;
  disabled?: boolean;
}) {
  const draft = useComposerDraftStore((store) => store.getDraftSession(draftId));
  return (
    <NewThreadWorkstreamPicker
      draftId={draftId}
      environmentId={targetEnvironmentId}
      value={draft?.newThreadWorkstreamId ?? null}
      disabled={disabled}
      onChange={(id) => useComposerDraftStore.getState().setNewThreadWorkstream(draftId, id)}
      alwaysShow={draft?.newThreadAlwaysShow ?? false}
      onAlwaysShowChange={(alwaysShow) =>
        useComposerDraftStore.getState().setNewThreadAlwaysShow(draftId, alwaysShow)
      }
    />
  );
}

it("selects, persists, and clears an eligible Workstream on the current draft", async () => {
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(project, draftId, {
    threadId: ThreadId.make("picker-test-thread"),
  });
  try {
    await using _screen = await render(<DraftPicker />, { router: false });
    await page.getByRole("button", { name: "Workstream for new thread" }).click();
    await expect.element(page.getByRole("option", { name: "Paused" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "Snoozed" })).not.toBeInTheDocument();
    await page.getByRole("option", { name: "Alpha" }).click();
    expect(
      partializeComposerDraftStoreState(useComposerDraftStore.getState()).draftThreadsByThreadKey[
        draftId
      ]?.newThreadWorkstreamId,
    ).toBe("alpha");

    await page.getByRole("button", { name: "Workstream: Alpha" }).click();
    await page.getByRole("option", { name: "Unassigned" }).click();
    await expect
      .element(page.getByRole("button", { name: "Workstream for new thread" }))
      .toBeVisible();
    expect(drafts.getDraftSession(draftId)?.newThreadWorkstreamId).toBeUndefined();
  } finally {
    drafts.clearDraftThread(draftId);
  }
});

it.each(["subtle", "pill"] as const)(
  "places draft Workstream and Always show beside the paperclip in the %s style",
  async (style) => {
    using _style = { [Symbol.dispose]: resetComposerWorkstreamStyle };
    using _picker = { [Symbol.dispose]: resetPickerState };
    enableAlwaysShow();
    setComposerWorkstreamStyle(style);
    const composerActions = (draft: boolean) => (
      <ComposerLayoutActions>
        <div className="me-1.5 flex shrink-0 items-center">
          <ComposerAttachButton onOpenPicker={() => {}} />
        </div>
        {draft ? <DraftPicker /> : <ThreadWorkstreamPicker thread={mainThread} canOperate />}
      </ComposerLayoutActions>
    );
    const geometry = (name: string) => {
      const attach = page.getByRole("button", { name: "Attach files" }).element();
      const workstream = page.getByRole("button", { name }).element();
      const alwaysShow = page.getByRole("button", { name: "Always show thread: off" }).element();
      const picker = workstream.closest('[data-workstream-assign-drop-target="inline"]')!;
      const attachRect = attach.getBoundingClientRect();
      const workstreamRect = workstream.getBoundingClientRect();
      const alwaysShowRect = alwaysShow.getBoundingClientRect();
      expect(picker.nextElementSibling).toBe(alwaysShow);
      expect(attachRect.right).toBeLessThan(workstreamRect.left);
      expect(workstreamRect.right).toBeLessThan(alwaysShowRect.left);
      expect(picker.previousElementSibling?.getAttribute("data-orientation") === "vertical").toBe(
        style === "subtle",
      );
      return [
        workstreamRect.left - attachRect.right,
        workstreamRect.top - attachRect.top,
        workstreamRect.width,
        workstreamRect.height,
        alwaysShowRect.left - workstreamRect.right,
        alwaysShowRect.width,
        alwaysShowRect.height,
        getComputedStyle(workstream).backgroundColor,
      ];
    };

    await using screen = await render(composerActions(true), { router: false });
    const draftGeometry = geometry("Workstream for new thread");
    await screen.rerender(composerActions(false));
    expect(geometry("Workstream for thread")).toEqual(draftGeometry);
  },
);

it("toggles Always show on and off on the draft before a thread exists", async () => {
  using _picker = { [Symbol.dispose]: resetPickerState };
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(project, draftId, {
    threadId: ThreadId.make("picker-test-thread"),
  });
  try {
    enableAlwaysShow();
    await using _screen = await render(<DraftPicker />, { router: false });
    const off = page.getByRole("button", { name: "Always show thread: off" });
    await expect.element(off).toHaveTextContent("AS");
    await expect.element(off).toHaveAttribute("aria-pressed", "false");
    await off.click();

    const on = page.getByRole("button", { name: "Always show thread: on" });
    await expect.element(on).toHaveAttribute("aria-pressed", "true");
    expect(drafts.getDraftSession(draftId)?.newThreadAlwaysShow).toBe(true);
    await on.click();

    await expect.element(off).toHaveAttribute("aria-pressed", "false");
    expect(drafts.getDraftSession(draftId)?.newThreadAlwaysShow).toBe(false);
    expect(pickerController.setAlwaysShow).not.toHaveBeenCalled();
  } finally {
    drafts.clearDraftThread(draftId);
  }
});

it("shows draft Always show only when supported and disables it while busy or offline", async () => {
  using _picker = { [Symbol.dispose]: resetPickerState };
  await using screen = await render(<DraftPicker />, { router: false });
  const alwaysShow = page.getByRole("button", { name: "Always show thread: off" });
  await expect.element(alwaysShow).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Workstream for new thread" }))
    .toBeEnabled();

  enableAlwaysShow();
  await screen.rerender(<DraftPicker disabled />);
  await expect.element(alwaysShow).toBeDisabled();

  enableAlwaysShow(offlineEnvironmentId);
  await screen.rerender(<DraftPicker targetEnvironmentId={offlineEnvironmentId} />);
  await expect.element(alwaysShow).toBeDisabled();
  await expect
    .element(page.getByRole("button", { name: "Workstream for new thread" }))
    .toBeDisabled();

  enableAlwaysShow(unconfirmedEnvironmentId);
  await screen.rerender(<DraftPicker targetEnvironmentId={unconfirmedEnvironmentId} />);
  await expect.element(alwaysShow).not.toBeInTheDocument();
});

function dragFixture({
  sourceId = workstream.id,
  selected = null,
  targetEnvironmentId = environmentId,
  disabled = false,
  inline = false,
  rightGap = 48,
  canOperate = true,
}: {
  sourceId?: string;
  selected?: string | null;
  targetEnvironmentId?: EnvironmentId;
  disabled?: boolean;
  inline?: boolean;
  rightGap?: number;
  canOperate?: boolean;
} = {}) {
  const registry = AtomRegistry.make();
  const source = personalState.workstreams.find(({ id }) => id === sourceId)!;
  const controller: PersonalWorkstreamsController = {
    // Keep the drag source visible when its definition in the picker is closed or snoozed.
    state: Atom.make<PersonalWorkstreamsState>({
      ...personalState,
      workstreams: [{ ...source, lifecycle: "active", snoozedUntil: null }],
    }),
    canAssign: () => true,
    create: vi.fn(),
    rename: vi.fn(),
    setColor: vi.fn(),
    setLifecycle: vi.fn(),
    reorder: vi.fn(),
    remove: vi.fn(),
    assign: vi.fn(),
    createAndAssign: vi.fn(),
  };
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(project, draftId, {
    threadId: ThreadId.make("picker-drag-test-thread"),
  });
  drafts.setNewThreadWorkstream(draftId, selected);
  const onDropWorkstream = vi.fn((reference: WorkstreamReference) => {
    const prompt = drafts.getComposerDraft(draftId)?.prompt ?? "";
    return insertWorkstreamReference({
      target: draftId,
      reference,
      prompt,
      insertAtEnd: (text) => {
        drafts.setPrompt(draftId, prompt + text);
        return true;
      },
    });
  });
  const onUnclaimedDrag = vi.fn();
  return {
    ui: () => (
      <RegistryContext.Provider value={registry}>
        <WorkstreamNativeSidebar
          controller={controller}
          threads={[]}
          renderThread={() => null}
          canOperate={() => false}
          canReorder={() => false}
          reorder={async () => {}}
        />
        <div
          data-chat-column
          className="min-h-96"
          {...workstreamReferenceDropHandlers(onDropWorkstream)}
          onDragOver={onUnclaimedDrag}
          onDrop={onUnclaimedDrag}
        >
          <div data-conversation>Timeline</div>
          <form data-slot="composer-host" className="my-8 ms-24 w-96">
            <textarea aria-label="Prompt" className="block h-12 w-full" />
            <ComposerLayoutActions>
              <div className="me-1.5 flex shrink-0 items-center">
                <ComposerAttachButton onOpenPicker={() => {}} />
              </div>
              {inline ? (
                <ThreadWorkstreamPicker
                  thread={{ ...mainThread, environmentId: targetEnvironmentId }}
                  canOperate={canOperate}
                />
              ) : (
                <DraftPicker targetEnvironmentId={targetEnvironmentId} disabled={disabled} />
              )}
              <div data-chat-composer-actions="right" style={{ marginLeft: rightGap }}>
                <button type="button">Model</button>
              </div>
            </ComposerLayoutActions>
          </form>
        </div>
      </RegistryContext.Provider>
    ),
    onDropWorkstream,
    onUnclaimedDrag,
    assignment: () => drafts.getDraftSession(draftId)?.newThreadWorkstreamId ?? null,
    draft: () => drafts.getComposerDraft(draftId),
    [Symbol.dispose]() {
      finishWorkstreamReferenceDrag();
      drafts.clearDraftThread(draftId);
      registry.dispose();
      if (inline) resetPickerState();
    },
  };
}

function dragTargets(container: HTMLElement) {
  const column = container.querySelector("[data-chat-column]")!;
  const timeline = column.querySelector("[data-conversation]")!;
  const picker = column.querySelector("[data-workstream-assign-drop-target]")!;
  const header = container.querySelector<HTMLDivElement>("[data-workstream-header]")!;
  const transfer = new DataTransfer();
  // Chromium ignores dropEffect writes on a DataTransfer created outside a native drag.
  Object.defineProperty(transfer, "dropEffect", { value: "none", writable: true });
  const drag = (
    target: Element,
    type: string,
    relatedTarget?: Element,
    coords?: { readonly clientX: number; readonly clientY: number },
  ) =>
    target.dispatchEvent(
      new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        relatedTarget: relatedTarget ?? null,
        ...coords,
      }),
    );
  return {
    column,
    timeline,
    picker,
    transfer,
    drag,
    assignOver: () => picker.hasAttribute("data-workstream-assign-over"),
    referenceOver: () => column.hasAttribute("data-workstream-reference-over"),
    start: () => {
      expect(header.draggable).toBe(true);
      drag(header.querySelector("[data-personal-group-title]")!, "dragstart");
      expect(transfer.types).toContain(workstreamDragType);
    },
    end: () => drag(header, "dragend"),
  };
}

it.each([
  { scenario: "assigns an empty draft", selected: null },
  { scenario: "reassigns a draft", selected: "paused" },
  { scenario: "keeps the same assignment", selected: "alpha" },
])("$scenario when a sidebar Workstream is dropped on the picker", async ({ selected }) => {
  using fixture = dragFixture({ selected });
  await using screen = await render(fixture.ui(), { router: false });
  const target = dragTargets(screen.container);
  const button = target.picker.querySelector("button")!;

  await act(() => {
    target.start();
    expect(target.drag(target.timeline, "dragover")).toBe(false);
    expect(target.referenceOver()).toBe(true);
    expect(target.drag(button, "dragover")).toBe(false);
    expect(target.assignOver()).toBe(true);
    expect(target.referenceOver()).toBe(false);
    expect(target.transfer.dropEffect).toBe("move");
    target.drag(button, "dragleave", target.picker);
    expect(target.assignOver()).toBe(true);
    expect(target.drag(button, "drop")).toBe(false);
  });

  await expect.element(page.getByRole("button", { name: "Workstream: Alpha" })).toBeVisible();
  expect(fixture.assignment()).toBe("alpha");
  expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
  expect(target.assignOver()).toBe(false);
});

it("returns to copying a context reference when the drag moves back onto the chat column", async () => {
  using fixture = dragFixture({ selected: "paused" });
  await using screen = await render(fixture.ui(), { router: false });
  const target = dragTargets(screen.container);

  await act(() => {
    target.start();
    expect(target.drag(target.picker, "dragover")).toBe(false);
    expect(target.assignOver()).toBe(true);
    expect(target.drag(target.timeline, "dragover")).toBe(false);
    expect(target.assignOver()).toBe(false);
    expect(target.referenceOver()).toBe(true);
    expect(target.transfer.dropEffect).toBe("copy");
    expect(target.drag(target.timeline, "drop")).toBe(false);
  });

  expect(fixture.assignment()).toBe("paused");
  expect(fixture.onDropWorkstream).toHaveBeenCalledExactlyOnceWith({ id: "alpha", name: "Alpha" });
  expect(fixture.draft()?.workstreamContexts).toMatchObject([{ workstreamId: "alpha" }]);
  expect(fixture.draft()?.prompt).toContain("[Alpha](t3-context://v1/workstream/");
  expect(target.referenceOver()).toBe(false);
});

it("clears assignment feedback on leave and when the sidebar drag ends", async () => {
  using fixture = dragFixture();
  await using screen = await render(fixture.ui(), { router: false });
  const target = dragTargets(screen.container);

  await act(() => {
    target.start();
    target.drag(target.picker, "dragover");
    expect(target.assignOver()).toBe(true);
    target.drag(target.picker, "dragleave", target.timeline);
    expect(target.assignOver()).toBe(false);
    target.drag(target.picker, "dragover");
    expect(target.assignOver()).toBe(true);
    target.end();
    expect(target.assignOver()).toBe(false);
    expect(target.drag(target.picker, "drop")).toBe(true);
  });

  expect(fixture.assignment()).toBeNull();
  expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
});

it.each([
  { scenario: "a closed Workstream", sourceId: "closed" },
  { scenario: "a snoozed Workstream", sourceId: "snoozed" },
  { scenario: "a disabled picker", disabled: true },
  { scenario: "an unconfirmed environment", targetEnvironmentId: unconfirmedEnvironmentId },
  { scenario: "an offline environment", targetEnvironmentId: offlineEnvironmentId },
])("blocks assignment and context insertion for $scenario", async ({ scenario: _, ...options }) => {
  using fixture = dragFixture({ ...options, selected: "paused" });
  await using screen = await render(fixture.ui(), { router: false });
  const target = dragTargets(screen.container);

  await act(() => {
    target.start();
    expect(target.drag(target.timeline, "dragover")).toBe(false);
    expect(target.referenceOver()).toBe(true);
    expect(target.drag(target.picker, "dragover")).toBe(true);
    expect(target.assignOver()).toBe(false);
    expect(target.referenceOver()).toBe(false);
    expect(target.drag(target.picker, "drop")).toBe(false);
  });

  expect(fixture.assignment()).toBe("paused");
  expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
  expect(fixture.onUnclaimedDrag).not.toHaveBeenCalled();
});

it.each(["Files", "text/plain", workstreamDragType])(
  "lets an unrelated %s drag pass through the picker",
  async (type) => {
    using fixture = dragFixture();
    await using screen = await render(fixture.ui(), { router: false });
    const target = dragTargets(screen.container);
    if (type === "Files") {
      target.transfer.items.add(new File(["example"], "example.txt"));
    } else {
      target.transfer.setData(type, "alpha");
    }

    expect(target.drag(target.picker, "dragover")).toBe(true);
    expect(target.drag(target.picker, "drop")).toBe(true);
    expect(fixture.onUnclaimedDrag).toHaveBeenCalledTimes(2);
    expect(target.assignOver()).toBe(false);
    expect(target.referenceOver()).toBe(false);
    expect(fixture.assignment()).toBeNull();
    expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
  },
);

it.each([
  {
    side: "left",
    point: (r: DOMRect) => ({ clientX: r.left - 36, clientY: r.top + r.height / 2 }),
  },
  {
    side: "right",
    point: (r: DOMRect) => ({ clientX: r.right + 16, clientY: r.top + r.height / 2 }),
  },
  {
    side: "below",
    point: (r: DOMRect) => ({ clientX: r.left + r.width / 2, clientY: r.bottom + 36 }),
  },
])(
  "assigns the Workstream when dropped in the forgiving zone $side of the picker",
  async ({ point }) => {
    using fixture = dragFixture({ selected: null });
    await using screen = await render(
      <div style={{ padding: "80px 120px 120px" }}>{fixture.ui()}</div>,
      { router: false },
    );
    const target = dragTargets(screen.container);
    const rect = target.picker.getBoundingClientRect();
    const coords = point(rect);

    await act(() => {
      target.start();
      expect(target.drag(target.column, "dragover", undefined, coords)).toBe(false);
      expect(target.assignOver()).toBe(true);
      expect(target.referenceOver()).toBe(false);
      expect(target.transfer.dropEffect).toBe("move");
      expect(target.drag(target.column, "drop", undefined, coords)).toBe(false);
    });

    await expect.element(page.getByRole("button", { name: "Workstream: Alpha" })).toBeVisible();
    expect(fixture.assignment()).toBe("alpha");
    expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
    expect(target.assignOver()).toBe(false);
  },
);

it("does not expand the assignment zone upward into the composer above the picker", async () => {
  using fixture = dragFixture({ selected: "paused" });
  await using screen = await render(
    <div style={{ padding: "80px 120px 120px" }}>{fixture.ui()}</div>,
    { router: false },
  );
  const target = dragTargets(screen.container);
  const rect = target.picker.getBoundingClientRect();
  const above = { clientX: rect.left + rect.width / 2, clientY: rect.top - 4 };

  await act(() => {
    target.start();
    expect(target.drag(target.column, "dragover", undefined, above)).toBe(false);
    expect(target.assignOver()).toBe(false);
    expect(target.referenceOver()).toBe(true);
    expect(target.transfer.dropEffect).toBe("copy");
    expect(target.drag(target.column, "drop", undefined, above)).toBe(false);
  });

  expect(fixture.assignment()).toBe("paused");
  expect(fixture.onDropWorkstream).toHaveBeenCalledExactlyOnceWith({ id: "alpha", name: "Alpha" });
});

it("blocks ineligible drops inside the forgiving zone and clears highlight on column leave", async () => {
  using fixture = dragFixture({ sourceId: "closed", selected: "paused" });
  await using screen = await render(
    <div style={{ padding: "80px 120px 120px" }}>{fixture.ui()}</div>,
    { router: false },
  );
  const target = dragTargets(screen.container);
  const rect = target.picker.getBoundingClientRect();
  const below = { clientX: rect.left + rect.width / 2, clientY: rect.bottom + 24 };

  await act(() => {
    target.start();
    expect(target.drag(target.column, "dragover", undefined, below)).toBe(true);
    expect(target.assignOver()).toBe(false);
    expect(target.referenceOver()).toBe(false);
    expect(target.drag(target.column, "drop", undefined, below)).toBe(false);
  });

  expect(fixture.assignment()).toBe("paused");
  expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
});

it("keeps assign highlight steady when moving from picker into the forgiving zone and clears on column leave", async () => {
  using fixture = dragFixture({ selected: null });
  await using screen = await render(
    <div style={{ padding: "80px 120px 120px" }}>{fixture.ui()}</div>,
    { router: false },
  );
  const target = dragTargets(screen.container);
  const rect = target.picker.getBoundingClientRect();
  const below = { clientX: rect.left + rect.width / 2, clientY: rect.bottom + 24 };

  await act(() => {
    target.start();
    target.drag(target.picker, "dragover", undefined, {
      clientX: rect.left + 10,
      clientY: rect.top + 10,
    });
    expect(target.assignOver()).toBe(true);
    // Moving from picker into the forgiving zone below should keep the highlight active.
    target.drag(target.picker, "dragleave", target.column, below);
    expect(target.assignOver()).toBe(true);
    // Leaving the chat column entirely clears the highlight.
    target.drag(target.column, "dragleave", document.body);
    expect(target.assignOver()).toBe(false);
  });
});

it("selects, reassigns, and clears the persisted thread's Workstream", async () => {
  using _pickerState = { [Symbol.dispose]: resetPickerState };
  const picker = <ThreadWorkstreamPicker thread={mainThread} canOperate />;
  await using screen = await render(picker, { router: false });
  for (const [from, to, id] of [
    ["Workstream for thread", "Alpha", "alpha"],
    ["Workstream: Alpha", "Paused", "paused"],
    ["Workstream: Paused", "Unassigned", null],
  ] as const) {
    await page.getByRole("button", { name: from }).click();
    await page.getByRole("option", { name: to }).click();
    expect(pickerController.assign).toHaveBeenLastCalledWith(mainThread, id);
    if (id === null) pickerState = personalState;
    else setAssignment(mainThread, id);
    await screen.rerender(<ThreadWorkstreamPicker thread={mainThread} canOperate />);
  }
  await expect.element(page.getByRole("button", { name: "Workstream for thread" })).toBeEnabled();
  expect(pickerController.assign).toHaveBeenCalledTimes(3);
});

it("consumes a same-Workstream drop without another assignment or toast", async () => {
  setAssignment(mainThread, "alpha");
  const notify = vi.spyOn(toastManager, "add");
  try {
    using fixture = dragFixture({ inline: true });
    await using screen = await render(fixture.ui(), { router: false });
    const target = dragTargets(screen.container);
    const button = target.picker.querySelector("button")!;

    await act(() => {
      target.start();
      expect(target.drag(button, "dragover")).toBe(false);
      expect(target.assignOver()).toBe(true);
      expect(target.transfer.dropEffect).toBe("move");
      expect(target.drag(button, "drop")).toBe(false);
    });
    expect(target.assignOver()).toBe(false);
    expect(target.referenceOver()).toBe(false);
    expect(pickerController.assign).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
    expect(fixture.onUnclaimedDrag).not.toHaveBeenCalled();
  } finally {
    notify.mockRestore();
  }
});

it.each([
  { scenario: "unconfirmed", targetEnvironmentId: unconfirmedEnvironmentId },
  { scenario: "offline", targetEnvironmentId: offlineEnvironmentId },
  { scenario: "read-only", canOperate: false },
  { scenario: "controller-denied", controllerAllows: false },
])(
  "hides empty and disables assigned $scenario thread controls",
  async ({ targetEnvironmentId = environmentId, canOperate = true, controllerAllows = true }) => {
    const thread = { ...mainThread, environmentId: targetEnvironmentId };
    pickerController.canAssign.mockReturnValue(controllerAllows);
    using fixture = dragFixture({ inline: true, targetEnvironmentId, canOperate });
    await using screen = await render(fixture.ui(), { router: false });
    expect(screen.container.querySelector("[data-workstream-assign-drop-target]")).toBeNull();

    setAssignment(thread, "paused");
    await screen.rerender(fixture.ui());
    await expect.element(page.getByRole("button", { name: "Workstream: Paused" })).toBeDisabled();
    const target = dragTargets(screen.container);
    const rect = target.picker.getBoundingClientRect();
    const near = { clientX: rect.left - 2, clientY: rect.top + 2 };
    await act(() => {
      target.start();
      expect(target.drag(target.column, "dragover", undefined, near)).toBe(true);
      expect(target.assignOver()).toBe(false);
      expect(target.referenceOver()).toBe(false);
      expect(target.drag(target.column, "drop", undefined, near)).toBe(false);
    });
    expect(pickerController.assign).not.toHaveBeenCalled();
    expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
    expect(fixture.onUnclaimedDrag).not.toHaveBeenCalled();
  },
);

it("blocks a drop when the thread becomes pending during a drag", async () => {
  using fixture = dragFixture({ inline: true });
  await using screen = await render(fixture.ui(), { router: false });
  const target = dragTargets(screen.container);
  await act(() => {
    target.start();
    target.drag(target.picker, "dragover");
    expect(target.assignOver()).toBe(true);
  });
  pickerState = { ...personalState, pendingThreadKeys: new Set([personalThreadKey(mainThread)]) };
  await screen.rerender(fixture.ui());
  await expect.element(page.getByRole("button", { name: "Workstream for thread" })).toBeDisabled();
  await act(() => {
    expect(target.drag(target.picker, "dragover")).toBe(true);
    expect(target.assignOver()).toBe(false);
    expect(target.drag(target.picker, "drop")).toBe(false);
  });
  expect(pickerController.assign).not.toHaveBeenCalled();
  expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
});

it("switches from Plain to Pill live in Appearance and restores the default", async () => {
  using _style = { [Symbol.dispose]: resetComposerWorkstreamStyle };
  await using screen = await render(
    <>
      <ComposerWorkstreamStyleRow />
      <ThreadWorkstreamPicker thread={mainThread} canOperate />
    </>,
    { router: false },
  );
  const style = page.getByRole("combobox", { name: "Composer Workstream style" });
  const reset = page.getByRole("button", { name: "Reset Composer Workstream style to default" });
  const button = page.getByRole("button", { name: "Workstream for thread" }).element();
  const background = () => getComputedStyle(button).backgroundColor;
  const divider = () => screen.container.querySelector("[data-orientation=vertical]");
  await expect.element(style).toHaveTextContent("Plain (default)");
  await expect.element(reset).not.toBeInTheDocument();
  expect(background()).toBe("rgba(0, 0, 0, 0)");
  expect(divider()).not.toBeNull();

  await style.click();
  await page.getByRole("option", { name: "Pill" }).click();
  await expect.element(style).toHaveTextContent("Pill");
  expect(background()).not.toBe("rgba(0, 0, 0, 0)");
  expect(divider()).toBeNull();
  expect(window.localStorage.getItem("jones.composer-workstream-style.v1")).toBe('"pill"');

  await reset.click();
  await expect.element(style).toHaveTextContent("Plain (default)");
  expect(background()).toBe("rgba(0, 0, 0, 0)");
  expect(divider()).not.toBeNull();
  expect(window.localStorage.getItem("jones.composer-workstream-style.v1")).toBeNull();
});

it("matches the draft and active Workstream hover and drag styles", async () => {
  using _style = { [Symbol.dispose]: resetComposerWorkstreamStyle };
  using fixture = dragFixture({ inline: true });
  await using screen = await render(
    <>
      {fixture.ui()}
      <ComposerLayoutActions>
        <DraftPicker />
      </ComposerLayoutActions>
    </>,
    { router: false },
  );
  const target = dragTargets(screen.container);
  const inline = page.getByRole("button", { name: "Workstream for thread" });
  const draft = page.getByRole("button", { name: "Workstream for new thread" });
  const draftTarget = draft.element().closest('[data-workstream-assign-drop-target="inline"]')!;
  const inlineButtonStyle = getComputedStyle(inline.element());
  const draftButtonStyle = getComputedStyle(draft.element());
  const inlineTargetStyle = getComputedStyle(target.picker);
  const draftTargetStyle = getComputedStyle(draftTarget);
  const transparent = "rgba(0, 0, 0, 0)";

  expect(inlineButtonStyle.backgroundColor).toBe(transparent);
  expect(inlineTargetStyle.backgroundColor).toBe(transparent);
  expect(inlineButtonStyle.boxShadow).toBe("none");
  expect(inlineTargetStyle.boxShadow).toBe("none");

  await draft.hover();
  const hoverBackground = draftButtonStyle.backgroundColor;
  expect(hoverBackground).not.toBe(transparent);
  target.start();
  expect(target.drag(draft.element(), "dragover")).toBe(false);
  expect(draftTarget).toHaveAttribute("data-workstream-assign-over");
  const dragBackground = draftTargetStyle.backgroundColor;
  const dragRing = draftTargetStyle.boxShadow;
  expect(dragBackground).not.toBe(transparent);
  expect(dragRing).toContain("inset");
  expect(draftButtonStyle.backgroundColor).toBe(transparent);
  target.end();

  await inline.hover();
  expect(inlineButtonStyle.backgroundColor).toBe(hoverBackground);
  expect(inlineButtonStyle.boxShadow).toBe("none");
  expect(inlineTargetStyle.boxShadow).toBe("none");

  for (const style of ["subtle", "pill"] as const) {
    if (style === "pill") await act(() => setComposerWorkstreamStyle(style));
    target.start();
    expect(target.drag(inline.element(), "dragover")).toBe(false);
    expect(target.assignOver()).toBe(true);
    expect(inlineTargetStyle.backgroundColor).toBe(dragBackground);
    expect(inlineTargetStyle.boxShadow).toBe(dragRing);
    expect(inlineButtonStyle.backgroundColor).toBe(transparent);
    target.end();
  }
});

it.each([390, 1120])(
  "centers and truncates the inline control at a %dpx viewport",
  async (width) => {
    const previous = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(width, 740);
    try {
      const longName = "A very long Workstream name ".repeat(12).trim();
      pickerState = { ...personalState, workstreams: [{ ...workstream, name: longName }] };
      setAssignment(mainThread, workstream.id);
      using fixture = dragFixture({ inline: true });
      await using screen = await render(fixture.ui(), { router: false });
      const target = dragTargets(screen.container);
      const attach = page.getByRole("button", { name: "Attach files" }).element();
      const pill = page.getByRole("button", { name: `Workstream: ${longName}` }).element();
      const label = pill.querySelector("[data-composer-label-motion]")!;
      const rect = pill.getBoundingClientRect();
      const attachRect = attach.getBoundingClientRect();

      expect(rect.height).toBe(28);
      expect(attachRect.height).toBe(rect.height);
      expect(attachRect.top).toBe(rect.top);
      expect(attachRect.right).toBeLessThan(rect.left);
      expect(pill.querySelector("svg")!.getBoundingClientRect().width).toBe(14);
      expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
      expect(
        target.column.querySelector("[data-chat-composer-actions] button")!.getBoundingClientRect()
          .left,
      ).toBeGreaterThan(rect.right);
    } finally {
      await page.viewport(previous.width, previous.height);
    }
  },
);

function inlineGeometry(container: HTMLElement) {
  const target = dragTargets(container);
  const pill = target.picker.getBoundingClientRect();
  const card = target.column.querySelector("form")!.getBoundingClientRect();
  const attach = page
    .getByRole("button", { name: "Attach files" })
    .element()
    .getBoundingClientRect();
  const model = page.getByRole("button", { name: "Model" }).element().getBoundingClientRect();
  return {
    target,
    pill,
    card,
    model,
    attachX: Math.round(attach.left + attach.width / 2),
    centerX: Math.round(pill.left + pill.width / 2),
    centerY: Math.round(pill.top + pill.height / 2),
    rightEdge: pill.right + Math.max(pill.width * 0.25, 24),
    bottomEdge: pill.bottom + Math.max(pill.height * 1.5, 48),
  };
}

it.each<{
  area: string;
  effect: "copy" | "move";
  rightGap?: number;
  point: (geometry: ReturnType<typeof inlineGeometry>) => [number, number];
}>([
  { area: "one pixel above the pill", effect: "copy", point: (g) => [g.centerX, g.pill.top - 1] },
  { area: "at the card's left edge", effect: "move", point: (g) => [g.card.left, g.centerY] },
  { area: "over the paperclip", effect: "move", point: (g) => [g.attachX, g.centerY] },
  { area: "left of the card", effect: "copy", point: (g) => [g.card.left - 1, g.centerY] },
  {
    area: "at the right halo edge",
    effect: "move",
    point: (g) => [Math.floor(g.rightEdge), g.centerY],
  },
  {
    area: "beyond the right halo",
    effect: "copy",
    point: (g) => [Math.floor(g.rightEdge) + 1, g.centerY],
  },
  {
    area: "just before the model picker",
    effect: "move",
    rightGap: 4,
    point: (g) => [Math.ceil(g.model.left) - 1, g.centerY],
  },
  {
    area: "on the model picker's left edge",
    effect: "copy",
    rightGap: 4,
    point: (g) => [Math.ceil(g.model.left), g.centerY],
  },
  {
    area: "at the bottom halo edge",
    effect: "move",
    point: (g) => [g.centerX, Math.floor(g.bottomEdge)],
  },
  {
    area: "beyond the bottom halo",
    effect: "copy",
    point: (g) => [g.centerX, Math.floor(g.bottomEdge) + 1],
  },
])("routes drops $area to $effect", async ({ effect, rightGap = 48, point }) => {
  using fixture = dragFixture({ inline: true, rightGap });
  await using screen = await render(fixture.ui(), { router: false });
  const geometry = inlineGeometry(screen.container);
  const { target } = geometry;
  const [clientX, clientY] = point(geometry);
  const element = document.elementFromPoint(clientX, clientY)!;
  expect(target.column.contains(element)).toBe(true);
  const coords = { clientX, clientY };

  await act(() => {
    target.start();
    expect(target.drag(element, "dragover", undefined, coords)).toBe(false);
    expect(target.transfer.dropEffect).toBe(effect);
    expect(target.assignOver()).toBe(effect === "move");
    expect(target.referenceOver()).toBe(effect === "copy");
    expect(target.drag(element, "drop", undefined, coords)).toBe(false);
  });

  if (effect === "move") {
    expect(pickerController.assign).toHaveBeenCalledExactlyOnceWith(mainThread, "alpha");
    expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
  } else {
    expect(pickerController.assign).not.toHaveBeenCalled();
    expect(fixture.onDropWorkstream).toHaveBeenCalledExactlyOnceWith({
      id: "alpha",
      name: "Alpha",
    });
  }
  expect(fixture.onUnclaimedDrag).not.toHaveBeenCalled();
  expect(target.assignOver()).toBe(false);
  expect(target.referenceOver()).toBe(false);
});

it.each(["Files", "text/plain"])("passes %s through the entire inline hit-zone", async (type) => {
  using fixture = dragFixture({ inline: true });
  await using screen = await render(fixture.ui(), { router: false });
  const { target, card, attachX, centerX, centerY } = inlineGeometry(screen.container);
  if (type === "Files") {
    target.transfer.items.add(new File(["example"], "example.txt"));
  } else {
    target.transfer.setData(type, "example");
  }
  for (const clientX of [card.left, attachX, centerX]) {
    const element = document.elementFromPoint(clientX, centerY)!;
    expect(target.column.contains(element)).toBe(true);
    const coords = { clientX, clientY: centerY };
    expect(target.drag(element, "dragover", undefined, coords)).toBe(true);
    expect(target.drag(element, "drop", undefined, coords)).toBe(true);
  }

  expect(target.transfer.dropEffect).toBe("none");
  expect(fixture.onUnclaimedDrag).toHaveBeenCalledTimes(6);
  expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
  expect(pickerController.assign).not.toHaveBeenCalled();
  expect(target.assignOver()).toBe(false);
  expect(target.referenceOver()).toBe(false);
});

it("renders a single column without profiles, with inline icons, a selection check, and search/create", async () => {
  using _pickerState = { [Symbol.dispose]: resetPickerState };
  const imageDataUrl =
    "data:image/svg+xml;base64," +
    btoa(
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#2563eb"/></svg>',
    );
  const imageProjectKey = `${environmentId}:/workspace/t3`;
  const monogramProjectKey = `${environmentId}:/workspace/fm`;
  mockNameIconProjects = [
    {
      projectKey: imageProjectKey,
      environmentId,
      workspaceRoot: "/workspace/t3",
      title: "Jones Code",
      faviconPath: "/workspace/t3/favicon.svg",
      projectIcon: null,
      displayName: "Jones Code",
    },
    {
      projectKey: monogramProjectKey,
      environmentId,
      workspaceRoot: "/workspace/fm",
      title: "App Flow",
      faviconPath: null,
      projectIcon: { kind: "monogram", color: "amber", text: "FM" },
      displayName: "App Flow",
    },
  ];
  pickerState = {
    ...personalState,
    workstreams: [
      {
        ...workstream,
        id: "t3",
        name: "Install Flow Work",
        nameIcon: { projectKey: imageProjectKey, updatedAt: timestamp },
      },
      {
        ...workstream,
        id: "fm",
        name: "App Flow Setup",
        nameIcon: { projectKey: monogramProjectKey, updatedAt: timestamp },
      },
      { ...workstream, id: "plain", name: "Long Running Work" },
    ],
  };

  mockFaviconUrls.set("/workspace/t3", imageDataUrl);

  const onChange = vi.fn();
  await using _screen = await render(
    <NewThreadWorkstreamPicker
      draftId={draftId}
      environmentId={environmentId}
      value={null}
      onChange={onChange}
      alwaysShow={false}
      onAlwaysShowChange={() => {}}
      disabled={false}
    />,
    { router: false },
  );

  await page.getByRole("button", { name: "Workstream for new thread" }).click();

  const popup = page.getByRole("dialog", { name: "Choose Workstream" }).element();
  const items = [...popup.querySelectorAll('[role="option"]')];
  expect(items.map((el) => el.textContent?.trim())).toEqual([
    "FMApp Flow Setup",
    "Install Flow Work",
    "Long Running Work",
    "Unassigned",
  ]);
  expect(popup.querySelector("[data-composer-workstream-profiles]")).toBeNull();
  expect(items.at(-1)?.previousElementSibling).toHaveAttribute("aria-hidden", "true");

  // Unassigned is checked and displays a checkmark indicator.
  const unassigned = page.getByRole("option", { name: "Unassigned", selected: true }).element();
  expect(unassigned.querySelector("[data-workstream-picker-check]")).not.toBeNull();

  // Image favicon (<img>) sits horizontally inline beside the label with a positive gap (never stacked above).
  const imageRow = page.getByRole("option", { name: "Install Flow Work" }).element();
  const img = imageRow.querySelector("img")!;
  const imageLabel = [...imageRow.querySelectorAll("span")].find(
    (span) => span.children.length === 0 && span.textContent === "Install Flow Work",
  )!;
  const imgRect = img.getBoundingClientRect();
  const imageLabelRect = imageLabel.getBoundingClientRect();
  expect(imageLabelRect.left).toBeGreaterThanOrEqual(imgRect.right + 6);
  expect(
    Math.abs((imgRect.top + imgRect.bottom) / 2 - (imageLabelRect.top + imageLabelRect.bottom) / 2),
  ).toBeLessThan(4);

  // Monogram favicon (FM) also sits inline with a positive gap before the label.
  const monogramRow = page.getByRole("option", { name: "App Flow Setup" }).element();
  const monogram = monogramRow.querySelector('[data-slot="project-monogram"]')!;
  const monogramLabel = [...monogramRow.querySelectorAll("span")].find(
    (span) => span.children.length === 0 && span.textContent === "App Flow Setup",
  )!;
  const monoRect = monogram.getBoundingClientRect();
  const monoLabelRect = monogramLabel.getBoundingClientRect();
  expect(monoLabelRect.left).toBeGreaterThanOrEqual(monoRect.right + 6);
  expect(
    Math.abs((monoRect.top + monoRect.bottom) / 2 - (monoLabelRect.top + monoLabelRect.bottom) / 2),
  ).toBeLessThan(4);

  const searchInput = page.getByRole("textbox", { name: "Search Workstreams" });
  await expect.element(searchInput).toBeVisible();
  await searchInput.fill("Flow");
  expect(
    page
      .getByRole("option")
      .all()
      .map((item) => item.element().getAttribute("aria-label")),
  ).toEqual(["App Flow Setup", "Install Flow Work", "Unassigned"]);
  await expect.element(page.getByRole("button", { name: /^Create/ })).not.toBeInTheDocument();
  await searchInput.fill("Fresh Stream");
  await page.getByRole("button", { name: "Create “Fresh Stream”" }).click();
  expect(pickerController.create).toHaveBeenCalledExactlyOnceWith({ name: "Fresh Stream" });
  expect(onChange).toHaveBeenCalledExactlyOnceWith("created:Fresh Stream");
});

it("uses create-and-assign in the thread picker and returns focus after Escape", async () => {
  using _pickerState = { [Symbol.dispose]: resetPickerState };
  await using _app = await render(<ThreadWorkstreamPicker thread={mainThread} canOperate />);
  const trigger = page.getByRole("button", { name: "Workstream for thread" });
  const search = page.getByRole("textbox", { name: "Search Workstreams" });
  await trigger.click();
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await search.fill("Fresh thread lane");
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(pickerController.createAndAssign).toHaveBeenCalledExactlyOnceWith(
    mainThread,
    "Fresh thread lane",
  );
  expect(pickerController.create).not.toHaveBeenCalled();
  await expect.element(search).not.toBeInTheDocument();
});

it("clears pending creation and returns focus to the search after a rejected request", async () => {
  using _pickerState = { [Symbol.dispose]: resetPickerState };
  pickerController.createAndAssign.mockRejectedValueOnce(new Error("synthetic connection failure"));
  await using _app = await render(<ThreadWorkstreamPicker thread={mainThread} canOperate />);
  await page.getByRole("button", { name: "Workstream for thread" }).click();
  const search = page.getByRole("textbox", { name: "Search Workstreams" });
  await search.fill("Fresh thread lane");
  const create = page.getByRole("button", { name: "Create “Fresh thread lane”" });
  await create.click();
  await expect.element(search).toHaveFocus();
  await expect.element(create).toBeEnabled();
  expect(pickerController.createAndAssign).toHaveBeenCalledTimes(1);

  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(pickerController.createAndAssign).toHaveBeenNthCalledWith(
    2,
    mainThread,
    "Fresh thread lane",
  );
  await expect.element(search).not.toBeInTheDocument();
});

function ProfileMenuFixture({
  left,
  onChoose,
  dock = "top",
  workstreams = personalState.workstreams,
}: {
  left: number;
  onChoose: (id: string | null) => void;
  dock?: "top" | "bottom";
  workstreams?: readonly PersonalWorkstreamView[];
}) {
  return (
    <div style={{ position: "absolute", left, [dock]: 65 }}>
      <ComposerWorkstreamMenu
        trigger={<button type="button">Workstream</button>}
        triggerLabel="Workstream"
        disabled={false}
        profileState={{
          supported: true,
          canEdit: true,
          canEditIcons: true,
          profiles: [fakeProfile("work", "Work", "a"), fakeProfile("home", "Home", "b")],
          profileIdByWorkstreamId: new Map(
            workstreams.map(({ id }) => [id, id === "paused" ? "home" : "work"]),
          ),
          profileIdByThreadKey: new Map(),
        }}
        initialProfileId="work"
        workstreams={workstreams}
        selectedId={null}
        unassignedLabel="Unassigned"
        nameIconProjects={[]}
        canCreate={false}
        onChoose={onChoose}
        onCreate={async () => false}
      />
    </div>
  );
}

it.for(["top", "bottom"] as const)(
  "pins Unassigned below a scrolling 14-Workstream profile with the trigger at the %s",
  async (dock) => {
    const workstreams = Array.from({ length: 14 }, (_, index) => ({
      ...workstream,
      id: `lane-${index + 1}`,
      name: `Lane ${index + 1}`,
    }));
    const onChoose = vi.fn();
    await using _app = await render(
      <ProfileMenuFixture left={250} dock={dock} workstreams={workstreams} onChoose={onChoose} />,
      { router: false },
    );
    const trigger = page.getByRole("button", { name: "Workstream" });
    await trigger.click();
    const listbox = page.getByRole("listbox", { name: "Workstreams" });
    await expect.element(listbox).toBeVisible();
    const unassigned = listbox.getByRole("option", { name: "Unassigned" }).element();
    const scrollbox = listbox.getByRole("option", { name: "Lane 1" }).element().parentElement!;
    const pinned = unassigned.getBoundingClientRect();
    const listBounds = listbox.element().getBoundingClientRect();
    const triggerBounds = trigger.element().getBoundingClientRect();
    expect(
      dock === "top" ? listBounds.top > triggerBounds.bottom : pinned.bottom < triggerBounds.top,
    ).toBe(true);
    expect(pinned.top).toBeGreaterThanOrEqual(scrollbox.getBoundingClientRect().bottom);
    expect(pinned.bottom).toBeLessThanOrEqual(listBounds.bottom);
    expect(
      unassigned.contains(
        document.elementFromPoint(pinned.left + 12, pinned.top + pinned.height / 2),
      ),
    ).toBe(true);
    const scrollBounds = scrollbox.getBoundingClientRect();
    const rowBottom = (name: string) =>
      listbox.getByRole("option", { name }).element().getBoundingClientRect().bottom;
    expect(rowBottom("Lane 9")).toBeLessThanOrEqual(scrollBounds.bottom);
    expect(rowBottom("Lane 10")).toBeGreaterThan(scrollBounds.bottom);
    expect(scrollbox.scrollHeight).toBeGreaterThan(scrollbox.clientHeight);
    expect(scrollbox.scrollTop).toBe(0);

    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(unassigned);
    expect(scrollbox.scrollTop).toBe(0);
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(listbox.getByRole("option", { name: "Lane 14" }).element());
    expect(scrollbox.scrollTop).toBeGreaterThan(0);
    expect(unassigned.getBoundingClientRect().top).toBe(pinned.top);
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(null);
  },
);

it("waits for profile hover intent and protects a diagonal return to Workstreams", async () => {
  const onChoose = vi.fn();
  await using _app = await render(<ProfileMenuFixture left={250} onChoose={onChoose} />, {
    router: false,
  });
  await page.getByRole("button", { name: "Workstream" }).click();
  const home = page.getByRole("button", { name: "Home" }).element();
  const profiles = document.querySelector("[data-composer-workstream-profiles]")!;
  const alpha = page.getByRole("option", { name: "Alpha" }).element();
  const menu = page.getByRole("dialog", { name: "Choose Workstream" }).element();
  const height = menu.getBoundingClientRect().height;
  using _timers = fakeTimers();
  const point = (type: string, options: PointerEventInit = {}) =>
    home.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", ...options }));
  await act(() => {
    point("pointerover");
    for (let step = 0; step < 4; step += 1) {
      vi.advanceTimersByTime(60);
      point("pointermove", { movementX: 12, movementY: -4 });
    }
    point("pointerout", { relatedTarget: alpha });
    vi.advanceTimersByTime(160);
  });
  expect(home.getAttribute("aria-pressed")).toBe("false");
  expect(profiles.querySelector('[aria-pressed="true"]')).toHaveAttribute("aria-label", "Work");

  await act(() => {
    point("pointerover");
    vi.advanceTimersByTime(139);
  });
  expect(home.getAttribute("aria-pressed")).toBe("false");
  await act(() => vi.advanceTimersByTime(1));
  expect(home.getAttribute("aria-pressed")).toBe("true");
  expect(page.getByRole("option", { name: "Paused" }).query()).not.toBeNull();
  expect(page.getByRole("option", { name: "Alpha" }).query()).toBeNull();
  expect(menu.getBoundingClientRect().height).toBe(height);
  expect(onChoose).not.toHaveBeenCalled();
});

it("keeps the profile choices and focus inside a pop-out that has no room to its left", async () => {
  const popout = window.open("about:blank", "", "popup,width=480,height=420");
  if (popout === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popout.close() };
  const body = popout.document.body;
  const onChoose = vi.fn();
  await using _app = await render(
    createPortal(
      <OwnerWindowContext value={popout}>
        <PortalContainerContext value={body}>
          <ProfileMenuFixture left={12} onChoose={onChoose} />
        </PortalContainerContext>
      </OwnerWindowContext>,
      body,
    ),
    { router: false },
  );
  const trigger = body.querySelector<HTMLButtonElement>('button[aria-label="Workstream"]')!;
  await act(() => trigger.click());
  const search = body.querySelector<HTMLInputElement>('input[aria-label="Search Workstreams"]')!;
  await vi.waitFor(() => expect(popout.document.activeElement).toBe(search));
  expect(body.querySelector("[data-composer-workstream-profiles]")).toHaveAttribute(
    "data-layout",
    "strip",
  );
  expect(document.querySelector("[data-composer-workstream-options]")).toBeNull();

  const PopoutKeyboardEvent = (popout as typeof window).KeyboardEvent;
  await act(() =>
    search.dispatchEvent(new PopoutKeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })),
  );
  expect(popout.document.activeElement).toHaveAttribute("aria-label", "Work");
  await act(() =>
    (popout.document.activeElement as HTMLElement).dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  );
  await vi.waitFor(() => expect(popout.document.activeElement).toBe(trigger));
  expect(onChoose).not.toHaveBeenCalled();
});

it("renders the AS button beside the thread Workstream picker and toggles always-show", async () => {
  resetPickerState();
  enableAlwaysShow();
  setAssignment(mainThread, workstream.id);

  const screen = await render(<ThreadWorkstreamPicker thread={mainThread} canOperate />);
  const button = page.getByRole("button", { name: "Always show thread: off" });
  await expect.element(button).toBeVisible();
  expect(button.element().textContent).toBe("AS");
  expect(button.element().getAttribute("aria-pressed")).toBe("false");

  await button.click();
  expect(pickerController.setAlwaysShow).toHaveBeenCalledExactlyOnceWith(mainThread, true);

  pickerState = {
    ...pickerState,
    alwaysShowThreadKeys: new Set([personalThreadKey(mainThread)]),
  };
  await screen.rerender(<ThreadWorkstreamPicker thread={mainThread} canOperate />);
  const activeButton = page.getByRole("button", { name: "Always show thread: on" });
  expect(activeButton.element().getAttribute("aria-pressed")).toBe("true");
  await activeButton.click();
  expect(pickerController.setAlwaysShow).toHaveBeenLastCalledWith(mainThread, false);

  await screen.rerender(<ThreadWorkstreamPicker thread={mainThread} canOperate={false} />);
  await expect.element(page.getByRole("button", { name: "Always show thread: on" })).toBeDisabled();
});
