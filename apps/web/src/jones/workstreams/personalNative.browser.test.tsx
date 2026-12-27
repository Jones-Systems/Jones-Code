import "~/index.css";
import { useRef, useState } from "react";
import { RegistryContext } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import {
  personalThreadKey,
  type PersonalWorkstreamsController,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PersonalWorkstream } from "@t3tools/contracts/jones/workstreamsPersonal";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { makeThreadFixture } from "../../test-fixtures";
import { summarizePersonalThreads } from "./personalPresentation";
import { act } from "../../../test/render";
import { renderPainted as render } from "./renderPainted.test-support";
import type { SidebarProfilesState } from "@t3tools/client-runtime/jones/sidebarProfiles";
import { fakeProfile } from "../sidebarProfiles/fakeProfiles.test-support";
import { sidebarProfilesController } from "../sidebarProfiles/state";
import { WorkstreamPicker } from "./WorkstreamPicker";
import { personalThreadAssignmentMenu } from "./personalThreadAssignmentMenu";
import { PersonalSidebarGroupHeader } from "./PersonalSidebarGroupHeader";
import {
  WorkstreamNativeSidebar,
  type NativeThreadExternalDrop,
} from "../../components/workstreams/WorkstreamNativeSidebar";
import { WorkstreamCreateForm } from "../../components/workstreams/WorkstreamSidebarSection";
import { dropPinnedThreadOnWorkstream } from "./sidebarThreadDrop";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  THREAD_CONTEXT_DROP_EVENT,
  threadContextDropTargetProps,
  useThreadContextDrop,
  useThreadContextDragGhost,
} from "../../components/chat/threadContextDrag";
import { ThreadContextDragGhost } from "../../components/chat/ThreadContextDragGhost";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useComposerDraftStore } from "../../composerDraftStore";
import { collectInlineContextIds } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  insertWorkstreamReference,
  workstreamReferenceDropHandlers,
} from "./workstreamReferenceDrop";
import { WorkstreamContextChip } from "./WorkstreamContextChip";
import { useWorkstreamSidebarReveal } from "./workstreamSidebarFocus";
import { openCommandPalette } from "../../commandPaletteBus";
import { useCommandPaletteStore } from "../../commandPaletteStore";
import { CommandPalette } from "../../components/CommandPaletteHost";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { personalWorkstreamsController } from "../../state/workstreamsPersonal";
const env = EnvironmentId.make("synthetic-env");
const thread = {
  environmentId: env,
  id: ThreadId.make("synthetic-thread"),
  title: "Synthetic thread",
  pinnedAt: "2026-11-12T12:00:00.000Z",
} as EnvironmentThreadShell;
const workstream = {
  id: "synthetic-work",
  name: "Alpha",
  lifecycle: "active" as const,
  color: null,
  orderKey: "n",
  createdAt: "2026-11-12T12:00:00.000Z",
  updatedAt: "2026-11-12T12:00:00.000Z",
};
function fixture() {
  const registry = AtomRegistry.make();
  const initial: PersonalWorkstreamsState = {
    workstreams: [workstream],
    environments: [{ environmentId: env, status: "ready", confirmed: true, workstreamCount: 1 }],
    assignmentsByThreadKey: new Map(),
    pendingThreadKeys: new Set(),
    canCreate: true,
  };
  const state = Atom.make(initial);
  const controller: PersonalWorkstreamsController = {
    state,
    canAssign: () => true,
    create: vi.fn(async () => ({ ok: true as const, value: workstream })),
    rename: vi.fn(),
    setColor: vi.fn(),
    setLifecycle: vi.fn(),
    reorder: vi.fn(),
    remove: vi.fn(),
    assign: vi.fn(async () => ({ ok: true as const, value: undefined })),
    createAndAssign: vi.fn(async () => ({ ok: true as const, value: workstream })),
  };
  return {
    registry,
    initial,
    controller,
    state,
    [Symbol.dispose]() {
      registry.dispose();
      localStorage.removeItem("jones:workstreams:collapsed:synthetic-work");
      localStorage.removeItem("jones:workstreams:unassigned-collapsed");
      localStorage.removeItem("jones:workstreams:named-hidden");
      localStorage.removeItem("jones:workstreams:shared-status-filter");
    },
  };
}

function ComposerReferenceTarget() {
  const target = useRef<HTMLFormElement | null>(null);
  const [references, setReferences] = useState<ReadonlyArray<ScopedThreadRef>>([]);
  const ghost = useThreadContextDragGhost();
  useThreadContextDrop(target, env, "synthetic-composer", (refs) => setReferences(refs));
  return (
    <form
      ref={target}
      aria-label="Reference composer"
      {...threadContextDropTargetProps()}
      style={{ height: 120 }}
    >
      Drop thread references here
      <output data-composer-references>{JSON.stringify(references)}</output>
      <output hidden data-composer-drag-ghost>
        {JSON.stringify(ghost)}
      </output>
    </form>
  );
}

const member = {
  ...thread,
  id: ThreadId.make("member"),
  title: "Workstream member",
  pinnedAt: null,
};
const unassigned = {
  ...thread,
  id: ThreadId.make("unassigned"),
  title: "Unassigned conversation",
  pinnedAt: null,
};

async function composerDragFixture(readOnly = false) {
  const hasComposerViewport = () => window.innerWidth === 1000 && window.innerHeight === 800;
  if (!hasComposerViewport()) {
    // The pointer sensor cancels on resize, so deliver the iframe's event before starting a drag.
    let resized = false;
    const onResize = () => {
      resized = hasComposerViewport();
    };
    window.addEventListener("resize", onResize);
    try {
      await page.viewport(1000, 800);
      await vi.waitFor(() => expect(resized).toBe(true));
    } finally {
      window.removeEventListener("resize", onResize);
    }
  }
  const setup = fixture();
  setup.registry.set(setup.state, {
    ...setup.initial,
    assignmentsByThreadKey: new Map([
      [
        personalThreadKey(member),
        { threadId: member.id, workstreamId: workstream.id, revision: 1, updatedAt: null },
      ],
    ]),
  });
  setup.controller.canAssign = () => !readOnly;
  const reorder = vi.fn(async () => {});
  const placeThread = vi.fn(async () => true);
  const previousSelection = useThreadSelectionStore.getState();
  useThreadSelectionStore.getState().clearSelection();
  return {
    ...setup,
    reorder,
    placeThread,
    ui: (
      <RegistryContext.Provider value={setup.registry}>
        <div style={{ display: "flex", gap: 24, width: 664, alignItems: "flex-start" }}>
          <div style={{ width: 320, flexShrink: 0 }}>
            <WorkstreamNativeSidebar
              controller={setup.controller}
              threads={[member, unassigned]}
              renderThread={(entry) => <li style={{ height: 48 }}>{entry.title}</li>}
              canOperate={() => !readOnly}
              canReorder={() => !readOnly}
              reorder={reorder}
              placeThread={placeThread}
            />
          </div>
          <div style={{ width: 320 }}>
            <ComposerReferenceTarget />
            <div data-outside-composer style={{ height: 120 }}>
              Outside composer
            </div>
          </div>
        </div>
        <ThreadContextDragGhost />
      </RegistryContext.Provider>
    ),
    [Symbol.dispose]() {
      useThreadSelectionStore.setState({
        selectedThreadKeys: previousSelection.selectedThreadKeys,
        anchorThreadKey: previousSelection.anchorThreadKey,
      });
      setup[Symbol.dispose]();
    },
  };
}

const dragPoint = (node: Element, fraction = 0.5) => {
  const rect = node.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height * fraction };
};
function dragPointer(
  target: EventTarget,
  type: string,
  point: { x: number; y: number },
  buttons = 1,
) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      isPrimary: true,
      pointerId: 1,
      button: 0,
      buttons,
      clientX: point.x,
      clientY: point.y,
    }),
  );
}
const nativeRow = (container: HTMLElement, entry: EnvironmentThreadShell) =>
  [...container.querySelectorAll<HTMLElement>("[data-personal-thread]")].find(
    (row) => row.dataset.personalThread === personalThreadKey(entry),
  )!;
const composerReferences = (container: HTMLElement) =>
  JSON.parse(container.querySelector("[data-composer-references]")!.textContent!);

describe("Workstream composer reference drags", () => {
  it.each(["conversation", "composer", "cancelled"] as const)(
    "handles a collapsed read-only Workstream drag onto %s",
    async (dropOn) => {
      using setup = fixture();
      const snoozed = {
        ...member,
        environmentId: EnvironmentId.make("other-environment"),
        id: ThreadId.make("snoozed-member"),
        title: "Snoozed member",
        snoozedUntil: "2099-01-01T00:00:00Z",
      };
      const settled = {
        ...member,
        id: ThreadId.make("settled-member"),
        title: "Settled member",
        settledOverride: "settled" as const,
      };
      setup.registry.set(setup.state, {
        ...setup.initial,
        canCreate: false,
        assignmentsByThreadKey: new Map(
          [member, snoozed, settled, thread].map((entry) => [
            personalThreadKey(entry),
            { threadId: entry.id, workstreamId: workstream.id, revision: 1, updatedAt: null },
          ]),
        ),
      });
      localStorage.setItem("jones:workstreams:collapsed:synthetic-work", "true");
      const destination = scopeThreadRef(thread.environmentId, thread.id);
      const draft = useComposerDraftStore.getState();
      const before = "Existing draft";
      draft.setPrompt(destination, before);
      try {
        await using screen = await render(
          <RegistryContext.Provider value={setup.registry}>
            <WorkstreamNativeSidebar
              controller={setup.controller}
              threads={[member]}
              renderThread={(entry) => <li>{entry.title}</li>}
              canOperate={() => false}
              canReorder={() => false}
              reorder={async () => {}}
            />
            <div
              data-chat-column
              {...workstreamReferenceDropHandlers((reference) =>
                insertWorkstreamReference({
                  target: destination,
                  reference,
                  prompt: before,
                  insertAtEnd: (text) => {
                    draft.setPrompt(destination, before + text);
                    return true;
                  },
                }),
              )}
            >
              <div data-conversation>Timeline</div>
              <form data-composer>Composer</form>
            </div>
          </RegistryContext.Provider>,
        );
        const header = screen.container.querySelector<HTMLElement>("[data-workstream-header]")!;
        const column = screen.container.querySelector("[data-chat-column]")!;
        const transfer = new DataTransfer();
        const drag = (target: Element, type: string) =>
          target.dispatchEvent(
            new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }),
          );
        const target = column.querySelector(
          dropOn === "composer" ? "form" : "[data-conversation]",
        )!;
        expect(header.draggable).toBe(true);
        expect(screen.container.querySelector("[data-personal-thread]")).toBeNull();
        await act(() => {
          drag(header.querySelector("[data-personal-group-title]")!, "dragstart");
          expect(drag(target, "dragover")).toBe(false);
        });
        expect(column.hasAttribute("data-workstream-reference-over")).toBe(true);
        expect(transfer.getData("text/plain")).toBe("");
        await act(() => {
          if (dropOn !== "cancelled") expect(drag(target, "drop")).toBe(false);
          drag(header, "dragend");
        });
        expect(column.hasAttribute("data-workstream-reference-over")).toBe(false);
        const result = draft.getComposerDraft(destination)!;
        if (dropOn === "cancelled") {
          expect(result.prompt).toBe(before);
          expect(result.threadContexts).toEqual([]);
          expect(result.workstreamContexts).toEqual([]);
        } else {
          expect(result.threadContexts).toEqual([]);
          expect(result.workstreamContexts).toHaveLength(1);
          const [record] = result.workstreamContexts;
          expect(record?.workstreamId).toBe(workstream.id);
          expect(record?.name).toBe("Alpha");
          expect(result.prompt).toBe(
            `${before} [Alpha](t3-context://v1/workstream/${record!.contextId}) `,
          );
          expect(result.prompt).not.toContain("Workstream:");
          expect(result.prompt).not.toContain("Unsettled threads:");
          expect(collectInlineContextIds(result.prompt)).toEqual([record!.contextId]);
        }
        expect(setup.controller.assign).not.toHaveBeenCalled();
        expect(setup.controller.reorder).not.toHaveBeenCalled();
      } finally {
        draft.setThreadContexts(destination, []);
        draft.setWorkstreamContexts(destination, []);
        draft.setPrompt(destination, "");
      }
    },
  );

  it("focuses and centers the sidebar on the Workstream title when a Workstream chip is clicked", async () => {
    using setup = fixture();
    const openSidebar = vi.fn();
    const clearSearch = vi.fn();
    const expandSnoozedShelf = vi.fn();
    function RevealHarness() {
      useWorkstreamSidebarReveal({
        openSidebar,
        clearSearch,
        isSnoozedWorkstream: () => false,
        expandSnoozedShelf,
      });
      return null;
    }

    await using screen = await render(
      <RegistryContext.Provider value={setup.registry}>
        <RevealHarness />
        <WorkstreamNativeSidebar
          controller={setup.controller}
          threads={[member]}
          renderThread={(entry) => <li>{entry.title}</li>}
          canOperate={() => false}
          canReorder={() => false}
          reorder={async () => {}}
        />
        <WorkstreamContextChip record={{ workstreamId: workstream.id, name: workstream.name }} />
      </RegistryContext.Provider>,
    );

    const header = screen.container.querySelector<HTMLElement>("[data-workstream-header]")!;
    const scrollIntoView = vi.spyOn(header, "scrollIntoView").mockImplementation(() => {});
    const chip = screen.container.querySelector<HTMLButtonElement>(
      `[data-workstream-chip-id="${workstream.id}"]`,
    )!;
    expect(chip.textContent).toBe("Alpha");
    expect(chip.getAttribute("aria-label")).toBe("Workstream, Alpha");

    await act(() => {
      chip.click();
    });

    await vi.waitFor(() => {
      expect(scrollIntoView).toHaveBeenCalledWith(
        expect.objectContaining({ block: "center", inline: "nearest" }),
      );
    });
    expect(openSidebar).toHaveBeenCalledTimes(1);
    expect(clearSearch).toHaveBeenCalledTimes(1);
    expect(expandSnoozedShelf).not.toHaveBeenCalled();
    expect(header.getAttribute("data-workstream-focus-highlight")).toBe("true");
  });
});

describe("personal thread composer reference drags", () => {
  it.each([
    { entry: unassigned, readOnly: false },
    { entry: member, readOnly: false },
    { entry: unassigned, readOnly: true },
    { entry: member, readOnly: true },
  ])(
    "drops $entry.title through the composer listener with readOnly=$readOnly",
    async ({ entry, readOnly }) => {
      using setup = await composerDragFixture(readOnly);
      await using screen = await render(setup.ui);
      const source = nativeRow(screen.container, entry);
      const composer = screen.container.querySelector<HTMLElement>("[data-thread-context-drop]")!;
      const at = dragPoint(composer);
      expect(document.elementFromPoint(at.x, at.y)?.closest("[data-thread-context-drop]")).toBe(
        composer,
      );
      await act(() => {
        dragPointer(source, "pointerdown", dragPoint(source));
        dragPointer(document, "pointermove", at);
      });
      expect(composer.dataset.threadContextOver).toBe("true");
      expect(document.querySelector("[data-personal-thread-insertion]")).toBeNull();
      const lifted = document.querySelector<HTMLElement>("[data-personal-thread-drag]");
      if (readOnly) expect(lifted).toBeNull();
      else expect(lifted?.hidden).toBe(true);
      expect(
        JSON.parse(composer.querySelector("[data-composer-drag-ghost]")!.textContent!),
      ).toEqual({
        ...at,
        title: entry.title,
        count: 1,
      });
      await act(() => dragPointer(document, "pointerup", at, 0));
      expect(composerReferences(screen.container)).toEqual([
        scopeThreadRef(entry.environmentId, entry.id),
      ]);
      expect(composer.hasAttribute("data-thread-context-over")).toBe(false);
      expect(document.querySelector("[data-personal-thread-drag]")).toBeNull();
      expect(source.style.opacity).toBe("");
      expect(composer.querySelector("[data-composer-drag-ghost]")!.textContent).toBe("null");
      await expect.element(page.getByText(entry.title, { exact: true })).toBeVisible();
      expect(setup.controller.assign).not.toHaveBeenCalled();
      expect(setup.reorder).not.toHaveBeenCalled();
      expect(setup.placeThread).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "matches pinned selected-thread references when the dragged row is selected=%s",
    async (selected) => {
      using setup = await composerDragFixture();
      const other = scopeThreadRef(
        EnvironmentId.make("other-environment"),
        ThreadId.make("other-thread"),
      );
      const active = scopeThreadRef(member.environmentId, member.id);
      useThreadSelectionStore.setState({
        selectedThreadKeys: new Set([
          scopedThreadKey(other),
          ...(selected ? [scopedThreadKey(active)] : []),
        ]),
      });
      await using screen = await render(setup.ui);
      const source = nativeRow(screen.container, member);
      const at = dragPoint(screen.container.querySelector("[data-thread-context-drop]")!);
      await act(() => {
        dragPointer(source, "pointerdown", dragPoint(source));
        dragPointer(document, "pointermove", at);
      });
      if (selected) await expect.element(page.getByText("+1", { exact: true })).toBeVisible();
      await act(() => dragPointer(document, "pointerup", at, 0));
      expect(composerReferences(screen.container)).toEqual(selected ? [other, active] : [active]);
      expect(setup.placeThread).not.toHaveBeenCalled();
    },
  );

  it("restores the lifted card and exact sidebar placement after leaving the composer", async () => {
    using setup = await composerDragFixture();
    await using screen = await render(setup.ui);
    const source = nativeRow(screen.container, unassigned);
    const neighbor = nativeRow(screen.container, member);
    const composer = screen.container.querySelector<HTMLElement>("[data-thread-context-drop]")!;
    const before = dragPoint(neighbor, 0.2);
    const sourceHeight = source.getBoundingClientRect().height;
    await act(() => {
      dragPointer(source, "pointerdown", dragPoint(source));
      dragPointer(document, "pointermove", dragPoint(composer));
    });
    expect(composer.dataset.threadContextOver).toBe("true");
    await act(() => dragPointer(document, "pointermove", before));
    expect(composer.hasAttribute("data-thread-context-over")).toBe(false);
    expect(document.querySelector<HTMLElement>("[data-personal-thread-drag]")?.hidden).toBe(false);
    const insertion = document.querySelector<HTMLElement>("[data-personal-thread-insertion]");
    expect(insertion?.nextElementSibling).toBe(neighbor);
    expect(insertion?.getBoundingClientRect().height).toBe(sourceHeight);
    expect(insertion?.dataset.personalThreadInsertion).toBe("before");
    await act(() => dragPointer(document, "pointerup", before, 0));
    expect(setup.placeThread).toHaveBeenCalledExactlyOnceWith(
      unassigned,
      workstream.id,
      member,
      false,
      undefined,
    );
    expect(composerReferences(screen.container)).toEqual([]);
  });

  it("does not use the last sidebar insertion when released outside every drop target", async () => {
    using setup = await composerDragFixture();
    await using screen = await render(setup.ui);
    const source = nativeRow(screen.container, unassigned);
    const composer = screen.container.querySelector<HTMLElement>("[data-thread-context-drop]")!;
    const outside = dragPoint(screen.container.querySelector("[data-outside-composer]")!);
    await act(() => {
      dragPointer(source, "pointerdown", dragPoint(source));
      dragPointer(document, "pointermove", dragPoint(nativeRow(screen.container, member), 0.2));
    });
    expect(document.querySelector("[data-personal-thread-insertion]")).not.toBeNull();
    await act(() => dragPointer(document, "pointermove", dragPoint(composer)));
    expect(composer.dataset.threadContextOver).toBe("true");
    await act(() => {
      dragPointer(document, "pointermove", outside);
      dragPointer(document, "pointerup", outside, 0);
    });
    expect(composerReferences(screen.container)).toEqual([]);
    expect(composer.hasAttribute("data-thread-context-over")).toBe(false);
    expect(document.querySelector("[data-personal-thread-drag]")).toBeNull();
    expect(document.querySelector("[data-personal-thread-insertion]")).toBeNull();
    expect(setup.placeThread).not.toHaveBeenCalled();
    expect(setup.controller.assign).not.toHaveBeenCalled();
    expect(setup.reorder).not.toHaveBeenCalled();
  });

  it("accepts a composer release reported as buttons=0 without a duplicate drop", async () => {
    using setup = await composerDragFixture();
    await using screen = await render(setup.ui);
    const source = nativeRow(screen.container, unassigned);
    const composer = screen.container.querySelector<HTMLElement>("[data-thread-context-drop]")!;
    let drops = 0;
    composer.addEventListener(THREAD_CONTEXT_DROP_EVENT, () => {
      drops += 1;
    });
    await act(() => {
      dragPointer(source, "pointerdown", dragPoint(source));
      dragPointer(document, "pointermove", dragPoint(nativeRow(screen.container, member), 0.2));
      dragPointer(document, "pointermove", dragPoint(composer), 0);
      dragPointer(document, "pointerup", dragPoint(composer), 0);
    });
    expect(composerReferences(screen.container)).toEqual([
      scopeThreadRef(unassigned.environmentId, unassigned.id),
    ]);
    expect(drops).toBe(1);
    expect(setup.placeThread).not.toHaveBeenCalled();
    expect(document.querySelector("[data-personal-thread-drag]")).toBeNull();
  });

  it.each(["Escape", "pointercancel", "unmount"])(
    "cleans the composer highlight and ghost on %s",
    async (cancel) => {
      using setup = await composerDragFixture();
      await using screen = await render(setup.ui);
      const source = nativeRow(screen.container, member);
      const composer = screen.container.querySelector<HTMLElement>("[data-thread-context-drop]")!;
      const at = dragPoint(composer);
      await act(() => {
        dragPointer(source, "pointerdown", dragPoint(source));
        dragPointer(document, "pointermove", at);
      });
      expect(composer.dataset.threadContextOver).toBe("true");
      if (cancel === "unmount") await screen.unmount();
      else
        await act(() => {
          if (cancel === "Escape")
            document.dispatchEvent(
              new KeyboardEvent("keydown", { bubbles: true, key: "Escape", code: "Escape" }),
            );
          else dragPointer(document, "pointercancel", at, 0);
        });
      expect(composer.hasAttribute("data-thread-context-over")).toBe(false);
      expect(document.querySelector("[data-personal-thread-drag]")).toBeNull();
      expect(source.style.opacity).toBe("");
      await act(() => dragPointer(document, "pointerup", at, 0));
      expect(composer.querySelector("[data-composer-references]")!.textContent).toBe("[]");
      expect(setup.placeThread).not.toHaveBeenCalled();
      expect(setup.controller.assign).not.toHaveBeenCalled();
      if (cancel !== "unmount")
        await expect.element(page.getByText(member.title, { exact: true })).toBeVisible();
    },
  );
});

describe("personal Workstreams native presentation", () => {
  it("deduplicates header totals without treating idle or read completions as Done", () => {
    const visited = "2026-11-12T11:00:00.000Z";
    const completed = "2026-11-12T12:00:00.000Z";
    const base = makeThreadFixture();
    const runtime = {
      status: "running" as const,
      providerName: "Codex",
      providerInstanceId: base.providerInstanceId,
      activeRunId: null,
      lastError: null,
      updatedAt: visited,
    };
    const done = makeThreadFixture({
      id: ThreadId.make("done"),
      runtime: null,
      lastVisitedAt: visited,
      latestRun: {
        runId: RunId.make("completed-run"),
        status: "completed",
        assistantMessageId: null,
        requestedAt: visited,
        startedAt: visited,
        completedAt: completed,
      },
    });
    const approval = makeThreadFixture({
      id: ThreadId.make("approval"),
      hasPendingApprovals: true,
    });
    const roster = [
      base,
      done,
      { ...done, id: ThreadId.make("read"), lastVisitedAt: completed },
      { ...base, id: ThreadId.make("working"), runtime },
      { ...base, id: ThreadId.make("failed"), runtime: { ...runtime, status: "failed" as const } },
      approval,
      approval,
      { ...approval, environmentId: EnvironmentId.make("another-env") },
      { ...base, id: ThreadId.make("request"), pendingGuestMessageCount: 1 },
    ];
    expect(summarizePersonalThreads(roster)).toEqual({
      total: 8,
      running: 1,
      attention: 3,
      failed: 1,
      done: 1,
    });
  });

  it("collapses Unassigned independently and restores the choice after remount", async () => {
    using setup = fixture();
    const { registry, controller, initial, state } = setup;
    const assigned = {
      ...thread,
      id: ThreadId.make("assigned"),
      title: "Assigned conversation",
      pinnedAt: null,
    };
    const populated = {
      ...initial,
      assignmentsByThreadKey: new Map([
        [
          personalThreadKey(assigned),
          { threadId: assigned.id, workstreamId: workstream.id, revision: 1, updatedAt: null },
        ],
      ]),
    };
    registry.set(state, populated);
    const sidebar = () => (
      <RegistryContext.Provider value={registry}>
        <WorkstreamNativeSidebar
          controller={controller}
          threads={[assigned, thread]}
          renderThread={(entry) => <li>{entry.title}</li>}
          canOperate={() => true}
          canReorder={() => false}
          reorder={async () => {}}
        />
      </RegistryContext.Provider>
    );
    await using screen = await render(sidebar());
    await expect
      .element(page.getByRole("button", { name: "Collapse Unassigned", exact: true }))
      .toMatchTextContent(/1 thread$/);
    await userEvent.click(page.getByRole("button", { name: "Collapse Unassigned", exact: true }));
    await expect.element(page.getByText(thread.title, { exact: true })).not.toBeInTheDocument();
    await expect.element(page.getByText(assigned.title, { exact: true })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Collapse Alpha", exact: true }));
    await expect.element(page.getByText(assigned.title, { exact: true })).not.toBeInTheDocument();
    await screen.rerender(<div />);
    registry.set(state, populated);
    await screen.rerender(sidebar());
    await expect
      .element(page.getByRole("button", { name: "Expand Unassigned", exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Expand Alpha", exact: true }))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Expand Unassigned", exact: true }));
    await expect.element(page.getByText(thread.title, { exact: true })).toBeVisible();
    await expect.element(page.getByText(assigned.title, { exact: true })).not.toBeInTheDocument();
  });
  it("keeps counts and status readable while closed, including pinned and filtered members", async () => {
    using setup = fixture();
    const { registry, controller, initial, state } = setup;
    const running = { ...thread, runtime: { status: "running" } } as EnvironmentThreadShell;
    const waiting = {
      ...thread,
      id: ThreadId.make("waiting"),
      hasPendingUserInput: true,
      runtime: null,
    } as EnvironmentThreadShell;
    const failed = {
      ...thread,
      id: ThreadId.make("failed"),
      runtime: { status: "failed" },
    } as EnvironmentThreadShell;
    const members = [running, waiting, failed];
    registry.set(state, {
      ...initial,
      assignmentsByThreadKey: new Map(
        members.map((entry) => [
          personalThreadKey(entry),
          { threadId: entry.id, workstreamId: workstream.id, revision: 1, updatedAt: null },
        ]),
      ),
    });
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <WorkstreamNativeSidebar
          controller={controller}
          threads={[]}
          summaryThreads={[...members, running]}
          renderThread={(entry) => <li>{entry.title}</li>}
          canOperate={() => true}
          canReorder={() => false}
          reorder={async () => {}}
        />
      </RegistryContext.Provider>,
    );
    await userEvent.click(page.getByRole("button", { name: "Collapse Alpha", exact: true }));
    const header = page.getByRole("button", { name: "Expand Alpha", exact: true });
    await expect.element(header).toHaveAccessibleDescription(/3 threads/);
    await expect.element(header).toHaveAccessibleDescription(/1 working/);
    await expect.element(header).toHaveAccessibleDescription(/1 need attention/);
    await expect.element(header).toHaveAccessibleDescription(/1 failed/);
  });
  it("keeps attention in the accessible summary and shows failures in the inline count", async () => {
    const summary = { total: 4, running: 1, attention: 2, done: 1, failed: 0 };
    await using screen = await render(
      <PersonalSidebarGroupHeader name="Alpha" collapsed onToggle={() => {}} summary={summary} />,
    );
    const header = page.getByRole("button", { name: "Expand Alpha", exact: true });
    await expect
      .element(header)
      .toHaveAccessibleDescription("4 threads, 1 working, 2 need attention, 1 done, 0 failed.");
    const count = () => screen.container.querySelector('[data-personal-group-count="inline"]')!;
    expect(count().textContent).toBe("4");
    await expect.element(page.getByText(/^[0-9]+ needs? attention$/)).not.toBeInTheDocument();
    await expect.element(page.getByText("0 failed", { exact: true })).not.toBeInTheDocument();
    await screen.rerender(
      <PersonalSidebarGroupHeader
        name="Alpha"
        collapsed
        onToggle={() => {}}
        summary={{ ...summary, failed: 1 }}
      />,
    );
    expect(count().textContent).toBe("1·4");
    expect(count().querySelector(".text-thread-failed")?.textContent).toBe("1");
    await expect
      .element(header)
      .toHaveAccessibleDescription("4 threads, 1 working, 2 need attention, 1 done, 1 failed.");
  });
  it("creates from the native form and uses the picker for assign, unassign and create-and-assign", async () => {
    using setup = fixture();
    const { registry, controller } = setup;
    const close = vi.fn();
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <WorkstreamCreateForm
          controller={controller}
          displayedProfileId={null}
          open
          onClose={close}
          onPendingChange={() => {}}
        />
      </RegistryContext.Provider>,
    );
    await userEvent.fill(page.getByRole("textbox", { name: "Workstream name" }), "New group");
    await userEvent.click(page.getByRole("button", { name: "Create", exact: true }));
    expect(controller.create).toHaveBeenCalledWith({ name: "New group" });
    await screen.rerender(
      <RegistryContext.Provider value={registry}>
        <WorkstreamPicker controller={controller} thread={thread} onClose={close} />
      </RegistryContext.Provider>,
    );
    await userEvent.click(page.getByRole("button", { name: "Alpha", exact: true }));
    expect(controller.assign).toHaveBeenCalledWith(thread, "synthetic-work");
    await userEvent.click(page.getByRole("button", { name: "Unassigned", exact: true }));
    expect(controller.assign).toHaveBeenLastCalledWith(thread, null);
    await userEvent.fill(page.getByRole("textbox", { name: "Search Workstreams" }), "Second group");
    await userEvent.click(page.getByRole("button", { name: "Create “Second group” and move" }));
    expect(controller.createAndAssign).toHaveBeenCalledWith(thread, "Second group");
  });
  // The narrowest supported form width is the binding containment case; order and creation
  // do not depend on width.
  it("keeps every control within a 240 px form and uses the supplied project order", async () => {
    using setup = fixture();
    const { registry, controller } = setup;
    const longName = "Volunteering and neighborhood events";
    registry.set(
      sidebarProfilesController.state as Atom.Writable<SidebarProfilesState, SidebarProfilesState>,
      {
        supported: true,
        canEdit: true,
        profiles: [fakeProfile("work", "Work", "a0"), fakeProfile("long", longName, "a1")],
        profileIdByWorkstreamId: new Map(),
        profileIdByThreadKey: new Map(),
      },
    );
    const projects = ["Zulu", "Alpha"].map((name) => ({
      projectKey: name,
      displayName: name,
      environmentId: env,
      workspaceRoot: `/synthetic/${name}`,
      title: name,
      faviconPath: null,
      projectIcon: { kind: "emoji" as const, emoji: "🟪" },
    }));
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <div style={{ width: 240 }}>
          <WorkstreamCreateForm
            controller={controller}
            displayedProfileId={null}
            canSetNameIcon
            nameIconProjects={projects}
            open
            onClose={() => {}}
            onPendingChange={() => {}}
          />
        </div>
      </RegistryContext.Provider>,
    );
    const name = screen.getByRole("textbox", { name: "Workstream name" });
    const icon = screen.getByRole("combobox", { name: "Icon", exact: true });
    const profile = screen.getByRole("button", { name: /^Profile for new Workstream/ });
    await expect.element(name).toHaveFocus();
    await expect.element(icon).toHaveAccessibleDescription("None");
    await userEvent.click(profile);
    await userEvent.click(page.getByRole("menuitemradio", { name: longName }));
    await expect.element(profile).toHaveAccessibleName(`Profile for new Workstream: ${longName}`);

    const form = name.element().closest("form")!;
    const box = (element: Element) => element.getBoundingClientRect();
    const input = box(name.element().closest('[data-slot="input-control"]')!);
    const iconBox = box(icon.element());
    const row = [
      profile,
      screen.getByRole("button", { name: "Cancel", exact: true }),
      screen.getByRole("button", { name: "Create", exact: true }),
    ].map((control) => box(control.element()));
    expect(form.scrollWidth).toBeLessThanOrEqual(form.clientWidth);
    // The icon is a square as tall as the name field, before it on the same row.
    expect(iconBox.width).toBeCloseTo(input.height, 0);
    expect(iconBox.height).toBeCloseTo(input.height, 0);
    expect(iconBox.top).toBeCloseTo(input.top, 0);
    expect(iconBox.right).toBeLessThanOrEqual(input.left);
    expect(input.width).toBeGreaterThan(150);
    // Below it, the long profile name gives way to Cancel and Create.
    expect(row[0]!.left).toBeCloseTo(iconBox.left, 0);
    expect(row[0]!.width).toBeGreaterThan(90);
    expect(row[0]!.right).toBeLessThanOrEqual(row[1]!.left);
    expect(row[1]!.right).toBeLessThanOrEqual(row[2]!.left);
    expect(row[2]!.right).toBeCloseTo(input.right, 0);
    for (const control of row) expect(control.top).toBeGreaterThanOrEqual(input.bottom);

    await userEvent.click(icon);
    const options = page.getByRole("option");
    await expect.element(options.nth(0)).toHaveTextContent("None");
    await expect.element(options.nth(1)).toHaveAccessibleName("Zulu");
    await expect.element(options.nth(2)).toHaveAccessibleName("Alpha");
    await userEvent.click(options.nth(1));
    await expect.element(icon).toHaveAccessibleDescription("Zulu");
    await userEvent.fill(name, "New group");
    await userEvent.keyboard("{Enter}");
    expect(controller.create).toHaveBeenCalledWith({
      name: "New group",
      nameIconProjectKey: "Zulu",
    });
  });
  it.each([240, 300])("keeps both open menus within a %i px form", async (width) => {
    using setup = fixture();
    const { registry, controller } = setup;
    const longProfile = "Volunteering and neighborhood events with the whole street";
    const longProject = "neighborhood-volunteering-events-and-newsletter-archive";
    registry.set(
      sidebarProfilesController.state as Atom.Writable<SidebarProfilesState, SidebarProfilesState>,
      {
        supported: true,
        canEdit: true,
        profiles: [fakeProfile("work", "Work", "a0"), fakeProfile("long", longProfile, "a1")],
        profileIdByWorkstreamId: new Map(),
        profileIdByThreadKey: new Map(),
      },
    );
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <div style={{ width }}>
          <WorkstreamCreateForm
            controller={controller}
            displayedProfileId={null}
            canSetNameIcon
            nameIconProjects={[
              {
                projectKey: longProject,
                displayName: longProject,
                environmentId: env,
                workspaceRoot: `/synthetic/${longProject}`,
                title: longProject,
                faviconPath: null,
                projectIcon: { kind: "emoji" as const, emoji: "🟪" },
              },
            ]}
            open
            onClose={() => {}}
            onPendingChange={() => {}}
          />
        </div>
      </RegistryContext.Provider>,
    );
    const box = (element: Element) => element.getBoundingClientRect();
    const create = screen.getByRole("button", { name: "Create", exact: true });
    const profile = screen.getByRole("button", { name: /^Profile for new Workstream/ });
    const expectWithinFields = (popup: Element) => {
      expect(box(popup).left).toBeCloseTo(box(profile.element()).left, 0);
      expect(box(popup).right).toBeLessThanOrEqual(box(create.element()).right + 0.5);
    };

    await userEvent.click(profile);
    const choice = page.getByRole("menuitemradio", { name: longProfile });
    await userEvent.click(choice);
    await userEvent.click(profile);
    await expect.element(choice).toHaveAttribute("aria-checked", "true");
    const menu = choice.element().closest('[data-slot="menu-popup"]')!;
    expectWithinFields(menu);
    // The name gives way; the swatch before it and the checkmark after it stay whole.
    const label = page.getByText(longProfile).last();
    const labelElement = label.element() as HTMLElement;
    expect(labelElement.scrollWidth).toBeGreaterThan(labelElement.clientWidth);
    expect(box(labelElement.previousElementSibling!).width).toBeGreaterThan(5);
    const check = box(labelElement.nextElementSibling!.querySelector("svg")!);
    expect(check.width).toBeCloseTo(14, 0);
    expect(check.left).toBeGreaterThanOrEqual(box(labelElement).right);
    expect(check.right).toBeLessThanOrEqual(box(menu).right);
    await userEvent.hover(label);
    await expect.element(label).toHaveAttribute("title", longProfile);
    await userEvent.keyboard("{Escape}");
    await expect.element(choice).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("combobox", { name: "Icon", exact: true }));
    const option = page.getByRole("option", { name: longProject });
    await expect.element(option).toBeVisible();
    expectWithinFields(option.element().closest('[data-slot="select-popup"]')!);
  });
  it("goes through the form by keyboard and keeps every choice after a failed create", async () => {
    using setup = fixture();
    const { registry, controller } = setup;
    const close = vi.fn();
    vi.mocked(controller.create).mockResolvedValue({
      ok: false,
      failure: { code: "offline", message: "Synthetic failure" },
    } as never);
    const state = sidebarProfilesController.state as Atom.Writable<
      SidebarProfilesState,
      SidebarProfilesState
    >;
    const profiles: SidebarProfilesState = {
      supported: true,
      canEdit: true,
      profiles: [fakeProfile("work", "Work", "a0"), fakeProfile("home", "Home", "a1")],
      profileIdByWorkstreamId: new Map(),
      profileIdByThreadKey: new Map(),
    };
    registry.set(state, profiles);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <WorkstreamCreateForm
          controller={controller}
          displayedProfileId={null}
          open
          onClose={close}
          onPendingChange={() => {}}
        />
      </RegistryContext.Provider>,
    );
    const profile = screen.getByRole("button", { name: /^Profile for new Workstream/ });
    // Without icon support the form is the name, the profile and the two buttons.
    expect(screen.getByRole("combobox").query()).toBeNull();
    await userEvent.keyboard("Kept{Tab}");
    await expect.element(profile).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("menuitemradio", { name: "Work" })).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await expect.element(profile).toHaveAccessibleName("Profile for new Workstream: Home");
    await expect.element(profile).toHaveFocus();
    await userEvent.keyboard("{Tab}");
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await userEvent.keyboard("{Tab}");
    await expect.element(screen.getByRole("button", { name: "Create" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(controller.create).toHaveBeenCalledWith({ name: "Kept" }));
    await expect.element(screen.getByRole("button", { name: "Create" })).toBeEnabled();
    expect(close).not.toHaveBeenCalled();
    await expect.element(screen.getByRole("textbox")).toHaveValue("Kept");
    await expect.element(profile).toHaveAccessibleName("Profile for new Workstream: Home");

    // A read-only environment shows the profile without offering to change it.
    await act(() => registry.set(state, { ...profiles, canEdit: false }));
    await expect.element(profile).toBeDisabled();
    // The picked profile was deleted: back to the active one, here none.
    await act(() => registry.set(state, { ...profiles, profiles: [profiles.profiles[0]!] }));
    await expect.element(profile).toHaveAccessibleName("Profile for new Workstream: No profile");
  });
  it("adds, changes and clears the icon from the ordered Workstream submenu", async () => {
    using setup = fixture();
    const { registry, controller, initial, state } = setup;
    const projects = (
      [
        ["Studio", "🟪"],
        ["Garden", "🌱"],
      ] as const
    ).map(([name, emoji]) => ({
      projectKey: name,
      displayName: name,
      environmentId: env,
      workspaceRoot: `/synthetic/${name}`,
      title: name,
      faviconPath: null,
      projectIcon: { kind: "emoji" as const, emoji },
    }));
    registry.set(state, { ...initial, canSetNameIcon: true });
    const setNameIcon = vi.fn<NonNullable<PersonalWorkstreamsController["setNameIcon"]>>(
      async (_id, projectKey) => {
        const value = { ...workstream, nameIcon: { projectKey, updatedAt: workstream.updatedAt } };
        registry.set(state, { ...initial, canSetNameIcon: true, workstreams: [value] });
        return { ok: true, value };
      },
    );
    controller.setNameIcon = setNameIcon;
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <WorkstreamNativeSidebar
          controller={controller}
          nameIconProjects={projects}
          threads={[thread]}
          renderThread={(entry) => <li>{entry.title}</li>}
          canOperate={() => true}
          canReorder={() => false}
          reorder={async () => {}}
        />
      </RegistryContext.Provider>,
    );
    const header = page.getByRole("button", { name: "Collapse Alpha", exact: true });
    const submenu = page.getByRole("menuitem", { name: "Change icon", exact: true });
    const choices = page.getByRole("group", { name: "Workstream icon", exact: true });
    const option = (name: string) => choices.getByRole("menuitemradio", { name, exact: true });
    const open = async () => {
      await header.click({ button: "right" });
      await userEvent.click(submenu);
    };

    await open();
    const options = choices.getByRole("menuitemradio");
    await expect.element(options.nth(0)).toHaveAccessibleName("None");
    await expect.element(options.nth(1)).toHaveAccessibleName("Studio");
    await expect.element(options.nth(2)).toHaveAccessibleName("Garden");
    await expect.element(option("None")).toHaveAttribute("aria-checked", "true");
    await userEvent.click(option("Studio"));
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
    await expect.element(page.getByText("🟪", { exact: true })).toBeVisible();

    await open();
    await expect.element(option("Studio")).toHaveAttribute("aria-checked", "true");
    await userEvent.click(option("Studio"));
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
    expect(setNameIcon).toHaveBeenCalledTimes(1);

    await open();
    await userEvent.click(option("Garden"));
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
    const gardenIcon = page.getByText("🌱", { exact: true });
    await expect.element(gardenIcon).toBeVisible();

    await open();
    await expect.element(option("Garden")).toHaveAttribute("aria-checked", "true");
    await userEvent.click(option("None"));
    await expect.element(gardenIcon).not.toBeInTheDocument();
    expect(setNameIcon.mock.calls).toEqual([
      [workstream.id, "Studio"],
      [workstream.id, "Garden"],
      [workstream.id, null],
    ]);
  });
  it("renders a pushed controller update without refresh and keeps a cached group visible while offline", async () => {
    using setup = fixture();
    const { registry, controller, initial, state } = setup;
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <WorkstreamNativeSidebar
          controller={controller}
          threads={[thread]}
          renderThread={(entry) => <li>{entry.title}</li>}
          canOperate={() => true}
          canReorder={() => false}
          reorder={async () => {}}
        />
      </RegistryContext.Provider>,
    );
    await expect
      .element(page.getByRole("button", { name: "Collapse Alpha", exact: true }))
      .toBeVisible();
    await act(() =>
      registry.set(state, {
        ...initial,
        workstreams: [{ ...workstream, name: "Changed on second client" }],
      }),
    );
    await expect
      .element(page.getByRole("button", { name: "Collapse Changed on second client", exact: true }))
      .toBeVisible();
    await act(() =>
      registry.set(state, {
        ...initial,
        environments: [
          { environmentId: env, status: "offline", confirmed: false, workstreamCount: 1 },
        ],
      }),
    );
    await expect
      .element(page.getByRole("button", { name: "Collapse Alpha", exact: true }))
      .toBeVisible();
  });
  it("ignores same-group header drops and cancels a drag whose assignment changed", async () => {
    using setup = fixture();
    const { registry, controller, initial, state } = setup;
    const native = { ...thread, pinnedAt: null };
    const assigned = {
      threadId: native.id,
      workstreamId: workstream.id,
      revision: 1,
      updatedAt: null,
    };
    registry.set(state, {
      ...initial,
      assignmentsByThreadKey: new Map([[personalThreadKey(native), assigned]]),
    });
    const reorder = vi.fn(async () => {});
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <WorkstreamNativeSidebar
          controller={controller}
          threads={[native]}
          renderThread={(entry) => <li>{entry.title}</li>}
          canOperate={() => true}
          canReorder={() => true}
          reorder={reorder}
        />
      </RegistryContext.Provider>,
    );
    const point = (node: Element) => {
      const rect = node.getBoundingClientRect();
      return { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    };
    const row = screen.container.querySelector("[data-personal-thread]")!;
    const header = screen.container.querySelector('[aria-label="Collapse Alpha"]')!;
    const pointer = (type: string, at: ReturnType<typeof point>, buttons = 1) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        button: 0,
        buttons,
        ...at,
      });
    await act(() => {
      row.dispatchEvent(pointer("pointerdown", point(row)));
      document.dispatchEvent(pointer("pointermove", point(header)));
      document.dispatchEvent(pointer("pointerup", point(header), 0));
    });
    expect(controller.assign).not.toHaveBeenCalled();
    expect(reorder).not.toHaveBeenCalled();
    await act(() => {
      row.dispatchEvent(pointer("pointerdown", point(row)));
      document.dispatchEvent(pointer("pointermove", point(header)));
    });
    await act(() => registry.set(state, initial));
    await act(() => document.dispatchEvent(pointer("pointerup", point(header), 0)));
    expect(controller.assign).not.toHaveBeenCalled();
    expect(reorder).not.toHaveBeenCalled();
  });
  it("reports an unexpected assignment failure and releases the guard for the next drop", async () => {
    using setup = fixture();
    const { registry, controller } = setup;
    vi.mocked(controller.assign).mockRejectedValueOnce(new Error("synthetic assignment failure"));
    const externalDropRef: { current: NativeThreadExternalDrop | null } = { current: null };
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <WorkstreamNativeSidebar
          controller={controller}
          threads={[thread]}
          externalDropRef={externalDropRef}
          renderThread={(entry) => <li>{entry.title}</li>}
          canOperate={() => true}
          canReorder={() => false}
          reorder={async () => {}}
        />
      </RegistryContext.Provider>,
    );
    const section = _screen.container.querySelector<HTMLElement>(
      '[data-native-workstream]:not([data-native-workstream="null"])',
    )!;
    const rect = section.getBoundingClientRect();
    const point = { x: rect.left + 2, y: rect.top + 2 };
    await act(async () => {
      expect(await externalDropRef.current!.dropExternal(point, thread)).toBe(false);
    });
    await act(async () => {
      expect(await externalDropRef.current!.dropExternal(point, thread)).toBe(true);
    });
    expect(controller.assign).toHaveBeenCalledTimes(2);
  });
  it.each([true, false])(
    "saves consecutive menu assignments with pinned=%s while the first save is pending",
    async (pinned) => {
      using setup = fixture();
      const { controller } = setup;
      let state = setup.initial;
      const entry = { ...thread, pinnedAt: pinned ? thread.pinnedAt : null };
      let finish!: (value: { ok: true; value: undefined }) => void;
      vi.mocked(controller.assign).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const menu = () =>
        personalThreadAssignmentMenu({
          controller,
          state,
          thread: entry,
          canOperate: () => true,
          openPicker: () => {},
        });
      expect(menu().items.find((item) => item.id === "assign-workstream:remove")?.checked).toBe(
        true,
      );
      state = {
        ...setup.initial,
        assignmentsByThreadKey: new Map([
          [
            personalThreadKey(entry),
            { threadId: entry.id, workstreamId: workstream.id, revision: 1, updatedAt: null },
          ],
        ]),
      };
      expect(
        menu().items.find((item) => item.id === `assign-workstream:group:${workstream.id}`)
          ?.checked,
      ).toBe(true);
      expect(menu().items.find((item) => item.id === "assign-workstream:remove")?.checked).toBe(
        false,
      );
      try {
        await act(() => menu().onAction(`assign-workstream:group:${workstream.id}`));
        await act(() => menu().onAction("assign-workstream:remove"));
        expect(controller.assign).toHaveBeenCalledTimes(2);
        expect(controller.assign).toHaveBeenLastCalledWith(entry, null);
      } finally {
        await act(() => finish({ ok: true, value: undefined }));
      }
    },
  );
  it("context unassign and external pinned drop confirm assignment before unpin; unpin failure keeps the assignment", async () => {
    using setup = fixture();
    const { registry, controller } = setup;
    const externalDropRef: { current: NativeThreadExternalDrop | null } = { current: null };
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <WorkstreamNativeSidebar
          controller={controller}
          threads={[thread]}
          externalDropRef={externalDropRef}
          renderThread={(entry) => <li>{entry.title}</li>}
          canOperate={() => true}
          canReorder={() => false}
          reorder={async () => {}}
        />
      </RegistryContext.Provider>,
    );
    await act(() =>
      personalThreadAssignmentMenu({
        controller,
        state: registry.get(setup.state),
        thread,
        canOperate: () => true,
        openPicker: () => {},
      }).onAction("assign-workstream:remove"),
    );
    expect(controller.assign).toHaveBeenLastCalledWith(thread, null);
    const section = document.querySelector<HTMLElement>(
      '[data-native-workstream]:not([data-native-workstream="null"])',
    )!;
    const rect = section.getBoundingClientRect();
    const unpin = vi.fn(async () => {
      throw new Error("synthetic failure");
    });
    const onError = vi.fn();
    await act(async () => {
      expect(
        dropPinnedThreadOnWorkstream({
          bridge: externalDropRef.current,
          thread,
          point: { x: rect.left + 2, y: rect.top + 2 },
          unpin,
          onError,
        }),
      ).toBe(true);
      await Promise.resolve();
    });
    expect(controller.assign).toHaveBeenLastCalledWith(thread, "synthetic-work");
    expect(unpin).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
  });
});

function seedPaletteWorkstreams(workstreams: readonly PersonalWorkstream[]): Disposable {
  personalWorkstreamsController.setEnvironments([
    {
      environmentId: env,
      generation: 1,
      connected: false,
      capable: true,
      writable: false,
    },
  ]);
  personalWorkstreamsController.loadCache({
    environmentId: env,
    sequence: 1,
    workstreams,
    assignments: [],
    importIssue: null,
  });
  return {
    [Symbol.dispose]() {
      personalWorkstreamsController.setEnvironments([]);
      removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
      localStorage.removeItem("jones:workstreams:named-hidden");
      useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
    },
  };
}

describe("command palette personal Workstream search", () => {
  it("lists matching workstreams first ahead of actions and centers the sidebar workstream on Enter, ignoring a gutter copy", async () => {
    const focusStream: PersonalWorkstream = {
      id: "ws-focus-migration",
      name: "Focus Migration",
      lifecycle: "active",
      color: null,
      orderKey: "n",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      deletedAt: null,
      rev: 1,
      origin: "synthetic-origin",
    };
    using _palette = seedPaletteWorkstreams([focusStream]);
    const openSidebar = vi.fn();
    const clearSearch = vi.fn();
    const expandSnoozedShelf = vi.fn();

    function PaletteHarness() {
      useWorkstreamSidebarReveal({
        openSidebar,
        clearSearch,
        isSnoozedWorkstream: () => false,
        expandSnoozedShelf,
      });
      return (
        <CommandPalette>
          <div data-jones-popout-workstream-sidebar="">
            <div data-workstream-group-slot={focusStream.id}>
              <div data-workstream-header style={{ height: 32 }}>
                Gutter Copy
              </div>
            </div>
          </div>
          <div data-slot="sidebar">
            <WorkstreamNativeSidebar
              controller={personalWorkstreamsController}
              threads={[]}
              renderThread={(entry) => <li>{entry.title}</li>}
              canOperate={() => false}
              canReorder={() => false}
              reorder={async () => {}}
            />
          </div>
        </CommandPalette>
      );
    }

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <PaletteHarness />
      </RegistryContext.Provider>,
    );

    const gutterHeader = screen.container.querySelector<HTMLElement>(
      `[data-jones-popout-workstream-sidebar] [data-workstream-group-slot="${focusStream.id}"] [data-workstream-header]`,
    )!;
    const sidebarHeader = screen.container.querySelector<HTMLElement>(
      `[data-slot="sidebar"] [data-workstream-group-slot="${focusStream.id}"] [data-workstream-header]`,
    )!;
    const gutterScrollIntoView = vi
      .spyOn(gutterHeader, "scrollIntoView")
      .mockImplementation(() => {});
    const sidebarScrollIntoView = vi
      .spyOn(sidebarHeader, "scrollIntoView")
      .mockImplementation(() => {});

    openCommandPalette({});
    const input = page.getByPlaceholder("Search commands, workstreams, projects, and threads...");
    await expect.element(input).toHaveFocus();
    await userEvent.fill(input, "focus");

    const firstOption = page.getByRole("option").first();
    await expect.element(firstOption).toHaveTextContent("Focus MigrationFocus in sidebar");
    await expect.element(firstOption).toHaveAttribute("data-highlighted");

    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => {
      expect(sidebarScrollIntoView).toHaveBeenCalledWith(
        expect.objectContaining({ block: "center", inline: "nearest" }),
      );
    });
    expect(gutterScrollIntoView).not.toHaveBeenCalled();
    expect(openSidebar).toHaveBeenCalledTimes(1);
    expect(clearSearch).toHaveBeenCalledTimes(1);
    expect(expandSnoozedShelf).not.toHaveBeenCalled();
    expect(sidebarHeader.getAttribute("data-workstream-focus-highlight")).toBe("true");
    expect(useCommandPaletteStore.getState().open).toBe(false);
  });

  it("expands the snoozed shelf and centers a snoozed workstream selected from the palette", async () => {
    const snoozedStream: PersonalWorkstream = {
      id: "ws-quarterly-snoozed",
      name: "Quarterly Review",
      lifecycle: "active",
      color: null,
      orderKey: "n",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      deletedAt: null,
      rev: 1,
      snoozedAt: "2026-12-01T00:00:00.000Z",
      snoozedUntil: "2099-01-01T00:00:00.000Z",
      origin: "synthetic-origin",
    };
    using _palette = seedPaletteWorkstreams([snoozedStream]);
    const openSidebar = vi.fn();
    const clearSearch = vi.fn();
    const expandSnoozedShelf = vi.fn();

    function SnoozedPaletteHarness() {
      useWorkstreamSidebarReveal({
        openSidebar,
        clearSearch,
        isSnoozedWorkstream: (id) => id === snoozedStream.id,
        expandSnoozedShelf,
      });
      return (
        <CommandPalette>
          <div data-slot="sidebar">
            <WorkstreamNativeSidebar
              controller={personalWorkstreamsController}
              threads={[]}
              snoozedWorkstreams={[snoozedStream]}
              renderThread={(entry) => <li>{entry.title}</li>}
              canOperate={() => false}
              canReorder={() => false}
              reorder={async () => {}}
            />
            <ul>
              <li data-snoozed-workstream-id={snoozedStream.id} style={{ height: 32 }}>
                <button type="button">{snoozedStream.name}</button>
              </li>
            </ul>
          </div>
        </CommandPalette>
      );
    }

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SnoozedPaletteHarness />
      </RegistryContext.Provider>,
    );

    const snoozedRow = screen.container.querySelector<HTMLElement>(
      `[data-snoozed-workstream-id="${snoozedStream.id}"]`,
    )!;
    const scrollIntoView = vi.spyOn(snoozedRow, "scrollIntoView").mockImplementation(() => {});

    openCommandPalette({});
    const input = page.getByPlaceholder("Search commands, workstreams, projects, and threads...");
    await expect.element(input).toHaveFocus();
    await userEvent.fill(input, "quarterly");

    const firstOption = page.getByRole("option").first();
    await expect.element(firstOption).toHaveTextContent("Quarterly ReviewSnoozed");
    await expect.element(firstOption).toHaveAttribute("data-highlighted");

    await userEvent.keyboard("{Enter}");

    await vi.waitFor(() => {
      expect(scrollIntoView).toHaveBeenCalledWith(
        expect.objectContaining({ block: "center", inline: "nearest" }),
      );
    });
    expect(openSidebar).toHaveBeenCalledTimes(1);
    expect(clearSearch).toHaveBeenCalledTimes(1);
    expect(expandSnoozedShelf).toHaveBeenCalledTimes(1);
    expect(snoozedRow.getAttribute("data-workstream-focus-highlight")).toBe("true");
  });
});
