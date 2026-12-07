import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type {
  PersonalWorkstreamsController,
  PersonalWorkstreamView,
  PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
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
import { NewThreadWorkstreamPicker } from "./NewThreadWorkstreamPicker";

vi.mock("../../state/workstreamsPersonal", () => ({
  usePersonalWorkstreams: () => ({ state: personalState }),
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
}: {
  sourceId?: string;
  selected?: string | null;
  targetEnvironmentId?: EnvironmentId;
  disabled?: boolean;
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
          <DraftPicker targetEnvironmentId={targetEnvironmentId} disabled={disabled} />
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
