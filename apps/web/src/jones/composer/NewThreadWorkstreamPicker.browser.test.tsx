import "~/index.css";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  personalThreadKey,
  type PersonalThreadRef,
  type PersonalWorkstreamsController,
  type PersonalWorkstreamView,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { createContext, useContext } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { WorkstreamNativeSidebar } from "../../components/workstreams/WorkstreamNativeSidebar";
import {
  DraftId,
  partializeComposerDraftStoreState,
  useComposerDraftStore,
} from "../../composerDraftStore";
import {
  finishWorkstreamReferenceDrag,
  insertWorkstreamReference,
  workstreamDragType,
  workstreamReferenceDropHandlers,
  type WorkstreamReference,
} from "../workstreams/workstreamReferenceDrop";
import {
  NewThreadWorkstreamPicker,
  ThreadWorkstreamPicker,
  useCanShowThreadWorkstreamPicker,
} from "./NewThreadWorkstreamPicker";

vi.mock("../../state/workstreamsPersonal", () => ({
  usePersonalWorkstreams: () => {
    const controller = useContext(PickerControllerContext);
    return { controller, state: useAtomValue(controller?.state ?? defaultPickerState) };
  },
  personalWorkstreamsController: {},
}));

const environmentId = EnvironmentId.make("picker-test-environment");
const unconfirmedEnvironmentId = EnvironmentId.make("picker-unconfirmed-environment");
const offlineEnvironmentId = EnvironmentId.make("picker-offline-environment");
const project = scopeProjectRef(environmentId, ProjectId.make("picker-test-project"));
const draftId = DraftId.make("picker-test-draft");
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
const defaultPickerState = Atom.make(personalState);
const PickerControllerContext = createContext<PersonalWorkstreamsController | null>(null);

function DraftPicker({
  targetEnvironmentId = environmentId,
  disabled = false,
}: {
  targetEnvironmentId?: EnvironmentId;
  disabled?: boolean;
}) {
  const selected = useComposerDraftStore(
    (store) => store.getDraftSession(draftId)?.newThreadWorkstreamId,
  );
  return (
    <NewThreadWorkstreamPicker
      environmentId={targetEnvironmentId}
      value={selected ?? null}
      disabled={disabled}
      onChange={(id) => useComposerDraftStore.getState().setNewThreadWorkstream(draftId, id)}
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
    await expect.element(page.getByRole("menuitemradio", { name: "Paused" })).toBeVisible();
    await expect
      .element(page.getByRole("menuitemradio", { name: "Snoozed" }))
      .not.toBeInTheDocument();
    await page.getByRole("menuitemradio", { name: "Alpha" }).click();
    expect(
      partializeComposerDraftStoreState(useComposerDraftStore.getState()).draftThreadsByThreadKey[
        draftId
      ]?.newThreadWorkstreamId,
    ).toBe("alpha");

    await page.getByRole("button", { name: "Workstream: Alpha" }).click();
    await page.getByRole("menuitemradio", { name: "No Workstream" }).click();
    await expect
      .element(page.getByRole("button", { name: "Workstream for new thread" }))
      .toBeVisible();
    expect(drafts.getDraftSession(draftId)?.newThreadWorkstreamId).toBeUndefined();
  } finally {
    drafts.clearDraftThread(draftId);
  }
});

function dragFixture({
  sourceId = workstream.id,
  selected = null,
  targetEnvironmentId = environmentId,
  disabled = false,
  persisted = false,
  pending = false,
  canOperate = true,
  canAssign = true,
}: {
  sourceId?: string;
  selected?: string | null;
  targetEnvironmentId?: EnvironmentId;
  disabled?: boolean;
  persisted?: boolean;
  pending?: boolean;
  canOperate?: boolean;
  canAssign?: boolean;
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
  const thread = {
    environmentId: targetEnvironmentId,
    id: ThreadId.make("picker-drag-test-thread"),
  };
  const threadKey = personalThreadKey(thread);
  const composerTarget = persisted ? scopeThreadRef(thread.environmentId, thread.id) : draftId;
  const assignment = (workstreamId: string | null) =>
    new Map([
      [threadKey, { threadId: thread.id, workstreamId, revision: 1, updatedAt: timestamp }],
    ]);
  const pickerState = Atom.make<PersonalWorkstreamsState>({
    ...personalState,
    assignmentsByThreadKey: selected === null ? new Map() : assignment(selected),
    pendingThreadKeys: new Set(pending ? [threadKey] : []),
  });
  const assign = vi.fn<PersonalWorkstreamsController["assign"]>(async (_, id) => {
    registry.set(pickerState, {
      ...registry.get(pickerState),
      assignmentsByThreadKey: assignment(id),
    });
    return { ok: true, value: undefined };
  });
  const pickerController: PersonalWorkstreamsController = {
    ...controller,
    state: pickerState,
    canAssign: () => canAssign,
    assign,
  };
  if (!persisted) {
    drafts.setProjectDraftThreadId(project, draftId, { threadId: thread.id });
    drafts.setNewThreadWorkstream(draftId, selected);
  }
  const onDropWorkstream = vi.fn((reference: WorkstreamReference) => {
    const prompt = drafts.getComposerDraft(composerTarget)?.prompt ?? "";
    return insertWorkstreamReference({
      target: composerTarget,
      reference,
      prompt,
      insertAtEnd: (text) => {
        drafts.setPrompt(composerTarget, prompt + text);
        return true;
      },
    });
  });
  const onUnclaimedDrag = vi.fn();
  return {
    ui: (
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
          {...workstreamReferenceDropHandlers(onDropWorkstream)}
          onDragOver={onUnclaimedDrag}
          onDrop={onUnclaimedDrag}
        >
          <div data-conversation>Timeline</div>
          <PickerControllerContext.Provider value={pickerController}>
            {persisted ? (
              <PersistedPicker thread={thread} canOperate={canOperate} />
            ) : (
              <DraftPicker targetEnvironmentId={targetEnvironmentId} disabled={disabled} />
            )}
          </PickerControllerContext.Provider>
        </div>
      </RegistryContext.Provider>
    ),
    onDropWorkstream,
    onUnclaimedDrag,
    assign,
    thread,
    assignment: () => drafts.getDraftSession(draftId)?.newThreadWorkstreamId ?? null,
    draft: () => drafts.getComposerDraft(composerTarget),
    [Symbol.dispose]() {
      finishWorkstreamReferenceDrag();
      drafts.clearDraftThread(composerTarget);
      registry.dispose();
    },
  };
}

function PersistedPicker({
  thread,
  canOperate,
}: {
  thread: PersonalThreadRef;
  canOperate: boolean;
}) {
  const visible = useCanShowThreadWorkstreamPicker(thread, canOperate);
  return (
    <div data-picker-visible={String(visible)}>
      <ThreadWorkstreamPicker thread={thread} canOperate={canOperate} />
    </div>
  );
}

function dragTargets(container: HTMLElement) {
  const column = container.querySelector("[data-chat-column]")!;
  const timeline = column.querySelector("[data-conversation]")!;
  const picker = column.querySelector("[data-workstream-assign-drop-target]")!;
  const header = container.querySelector<HTMLDivElement>("[data-workstream-header]")!;
  const transfer = new DataTransfer();
  // Chromium ignores dropEffect writes on a DataTransfer created outside a native drag.
  Object.defineProperty(transfer, "dropEffect", { value: "none", writable: true });
  const drag = (target: Element, type: string, relatedTarget?: Element) =>
    target.dispatchEvent(
      new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        relatedTarget: relatedTarget ?? null,
      }),
    );
  return {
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
  await using screen = await render(fixture.ui, { router: false });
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
  await using screen = await render(fixture.ui, { router: false });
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
  await using screen = await render(fixture.ui, { router: false });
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
  await using screen = await render(fixture.ui, { router: false });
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
    await using screen = await render(fixture.ui, { router: false });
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

it("assigns and clears a persisted thread through the picker menu", async () => {
  using fixture = dragFixture({ persisted: true });
  await using _screen = await render(fixture.ui, { router: false });
  const unassigned = page.getByRole("button", { name: "Workstream for thread" });
  await expect.element(unassigned).toHaveTextContent("Workstream");
  await unassigned.click();
  await page.getByRole("menuitemradio", { name: "Alpha" }).click();

  const assigned = page.getByRole("button", { name: "Workstream: Alpha" });
  await expect.element(assigned).toHaveTextContent("Alpha");
  expect(fixture.assign).toHaveBeenCalledExactlyOnceWith(fixture.thread, "alpha");

  await assigned.click();
  await page.getByRole("menuitemradio", { name: "No Workstream" }).click();
  await expect.element(unassigned).toBeVisible();
  expect(fixture.assign).toHaveBeenCalledTimes(2);
  expect(fixture.assign).toHaveBeenLastCalledWith(fixture.thread, null);
});

it.each([
  { scenario: "assigns an unassigned thread", selected: null },
  { scenario: "moves a thread from another Workstream", selected: "paused" },
  { scenario: "keeps the same Workstream without a write", selected: "alpha" },
])("$scenario on a persisted thread pill drop", async ({ selected }) => {
  using fixture = dragFixture({ persisted: true, selected });
  await using screen = await render(fixture.ui, { router: false });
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
    expect(target.drag(button, "drop")).toBe(false);
  });

  await expect.element(page.getByRole("button", { name: "Workstream: Alpha" })).toBeVisible();
  if (selected === "alpha") {
    expect(fixture.assign).not.toHaveBeenCalled();
  } else {
    expect(fixture.assign).toHaveBeenCalledExactlyOnceWith(fixture.thread, "alpha");
  }
  expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
  expect(fixture.draft()?.prompt ?? "").toBe("");
  expect(target.assignOver()).toBe(false);
});

it("inserts a timeline reference after moving the drag off the persisted thread pill", async () => {
  using fixture = dragFixture({ persisted: true, selected: "paused" });
  await using screen = await render(fixture.ui, { router: false });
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

  expect(fixture.assign).not.toHaveBeenCalled();
  expect(fixture.draft()?.prompt).toContain("[Alpha](t3-context://v1/workstream/");
  expect(fixture.draft()?.workstreamContexts).toMatchObject([{ workstreamId: "alpha" }]);
  expect(target.referenceOver()).toBe(false);
});

it.each([
  { scenario: "a closed Workstream", sourceId: "closed" },
  { scenario: "a snoozed Workstream", sourceId: "snoozed" },
  { scenario: "a pending write", pending: true },
  { scenario: "missing operate permission", canOperate: false },
  { scenario: "controller assignment denial", canAssign: false },
  { scenario: "an unconfirmed environment", targetEnvironmentId: unconfirmedEnvironmentId },
  { scenario: "an offline environment", targetEnvironmentId: offlineEnvironmentId },
])(
  "blocks persisted assignment and context insertion for $scenario",
  async ({ scenario: _, ...options }) => {
    using fixture = dragFixture({ ...options, persisted: true, selected: "paused" });
    await using screen = await render(fixture.ui, { router: false });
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

    expect(fixture.assign).not.toHaveBeenCalled();
    expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
    expect(fixture.onUnclaimedDrag).not.toHaveBeenCalled();
  },
);

it.each([
  { canOperate: false },
  { canAssign: false },
  { targetEnvironmentId: unconfirmedEnvironmentId },
  { targetEnvironmentId: offlineEnvironmentId },
])(
  "agrees with the visibility hook for unassigned threads when assignment is unavailable",
  async (options) => {
    using fixture = dragFixture({ ...options, persisted: true });
    await using screen = await render(fixture.ui, { router: false });

    expect(screen.container.querySelector('[data-picker-visible="false"]')).toBeEmptyDOMElement();
    await expect
      .element(page.getByRole("button", { name: "Workstream for thread" }))
      .not.toBeInTheDocument();
  },
);

it("keeps the assigned Workstream visible and disabled when offline", async () => {
  using fixture = dragFixture({
    persisted: true,
    selected: "alpha",
    targetEnvironmentId: offlineEnvironmentId,
  });
  await using screen = await render(fixture.ui, { router: false });

  expect(screen.container.querySelector('[data-picker-visible="true"]')).toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Workstream: Alpha" })).toBeDisabled();
});

it.each(["Files", "text/plain", workstreamDragType])(
  "lets unrelated %s drags through the persisted thread picker",
  async (type) => {
    using fixture = dragFixture({ persisted: true });
    await using screen = await render(fixture.ui, { router: false });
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
    expect(fixture.assign).not.toHaveBeenCalled();
    expect(fixture.onDropWorkstream).not.toHaveBeenCalled();
  },
);
