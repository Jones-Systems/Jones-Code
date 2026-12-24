import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import {
  personalThreadKey,
  type PersonalWorkstreamView,
  type PersonalWorkstreamsController,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { personalThreadAssignmentMenu } from "./personalThreadAssignmentMenu";
import {
  clearWorkstreamMenuIconCache,
  resolveWorkstreamMenuIconImages,
} from "./workstreamNameIconMenuImages";
import type { WorkstreamNameIconProject } from "./WorkstreamNameIconPicker";
import { WorkstreamPicker } from "./WorkstreamPicker";

const environmentId = EnvironmentId.make("workstream-icon-test-env");
const timestamp = "2026-12-05T21:00:00.000Z";

function makeWorkstream(
  id: string,
  name: string,
  projectKey: string | null,
): PersonalWorkstreamView {
  return {
    id,
    name,
    lifecycle: "active",
    color: null,
    orderKey: id,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...(projectKey ? { nameIcon: { projectKey, updatedAt: timestamp } } : {}),
  };
}

const projects: readonly WorkstreamNameIconProject[] = [
  {
    projectKey: "project:monogram",
    displayName: "Monogram App",
    environmentId,
    workspaceRoot: "/tmp/monogram",
    title: "Monogram App",
    faviconPath: null,
    projectIcon: { kind: "monogram", text: "MA", color: "blue" },
  },
  {
    projectKey: "project:emoji",
    displayName: "Emoji App",
    environmentId,
    workspaceRoot: "/tmp/emoji",
    title: "Emoji App",
    faviconPath: null,
    projectIcon: { kind: "emoji", emoji: "🚀" },
  },
  {
    projectKey: "project:lucide",
    displayName: "Lucide App",
    environmentId,
    workspaceRoot: "/tmp/lucide",
    title: "Lucide App",
    faviconPath: null,
    projectIcon: { kind: "lucide", name: "Rocket", color: "emerald" },
  },
  {
    projectKey: "project:fallback",
    displayName: "Fallback App",
    environmentId,
    workspaceRoot: "/tmp/fallback",
    title: "Fallback App",
    faviconPath: null,
    projectIcon: null,
  },
];

describe("workstream menu icons", () => {
  it("rasterizes configured workstream icons to PNG data URLs and attaches them to assignment menu items", async () => {
    clearWorkstreamMenuIconCache();
    const workstreams = [
      makeWorkstream("ws-monogram", "Monogram Workstream", "project:monogram"),
      makeWorkstream("ws-emoji", "Emoji Workstream", "project:emoji"),
      makeWorkstream("ws-lucide", "Lucide Workstream", "project:lucide"),
      makeWorkstream("ws-fallback", "Fallback Workstream", "project:fallback"),
      makeWorkstream("ws-plain", "Plain Workstream", null),
    ];

    const iconImages = await resolveWorkstreamMenuIconImages(workstreams, projects);

    expect(iconImages.get("ws-monogram")).toMatch(/^data:image\/png;base64,/);
    expect(iconImages.get("ws-emoji")).toMatch(/^data:image\/png;base64,/);
    expect(iconImages.get("ws-lucide")).toMatch(/^data:image\/png;base64,/);
    expect(iconImages.get("ws-fallback")).toMatch(/^data:image\/png;base64,/);
    expect(iconImages.has("ws-plain")).toBe(false);

    const state: PersonalWorkstreamsState = {
      workstreams,
      environments: [{ environmentId, status: "ready", confirmed: true, workstreamCount: 5 }],
      assignmentsByThreadKey: new Map(),
      pendingThreadKeys: new Set(),
      canCreate: true,
    };
    const controller = {
      state: Atom.make(state),
      canAssign: () => true,
      assign: vi.fn(),
      create: vi.fn(),
      createAndAssign: vi.fn(),
    } as unknown as PersonalWorkstreamsController;

    const menu = personalThreadAssignmentMenu({
      controller,
      state,
      thread: { environmentId, id: ThreadId.make("thread-1") },
      canOperate: () => true,
      openPicker: vi.fn(),
      iconImages,
    });

    const monogramItem = menu.items.find(
      (item) => item.id === "assign-workstream:group:ws-monogram",
    );
    const plainItem = menu.items.find((item) => item.id === "assign-workstream:group:ws-plain");
    expect(monogramItem?.iconImage).toBe(iconImages.get("ws-monogram"));
    expect(plainItem?.iconImage).toBeUndefined();
  });

  it("renders workstream icons in WorkstreamPicker rows", async () => {
    const workstreams = [
      makeWorkstream("ws-monogram", "Monogram Workstream", "project:monogram"),
      makeWorkstream("ws-plain", "Plain Workstream", null),
    ];
    const state: PersonalWorkstreamsState = {
      workstreams,
      environments: [{ environmentId, status: "ready", confirmed: true, workstreamCount: 2 }],
      assignmentsByThreadKey: new Map(),
      pendingThreadKeys: new Set(),
      canCreate: true,
    };
    const controller = {
      state: Atom.make(state),
      canAssign: () => true,
      assign: vi.fn(),
      create: vi.fn(),
      createAndAssign: vi.fn(),
    } as unknown as PersonalWorkstreamsController;

    await using _screen = await render(
      <WorkstreamPicker
        controller={controller}
        nameIconProjects={projects}
        thread={{ environmentId, id: ThreadId.make("thread-1") }}
        onClose={vi.fn()}
      />,
      { router: false },
    );

    const monogramButton = page.getByRole("button", { name: "Monogram Workstream" });
    await expect.element(monogramButton).toBeVisible();
    expect(monogramButton.element().querySelector('[data-slot="project-monogram"]')).not.toBeNull();

    const plainButton = page.getByRole("button", { name: "Plain Workstream" });
    await expect.element(plainButton).toBeVisible();
    expect(plainButton.element().querySelector('[data-slot="project-monogram"]')).toBeNull();
  });
});

it("describes automatic assignment only while the thread has that provenance", async () => {
  const thread = {
    environmentId: EnvironmentId.make("picker-test"),
    id: ThreadId.make("picker-thread"),
  };
  const key = personalThreadKey(thread);
  const timestamp = "2026-11-17T00:00:00.000Z";
  const initial: PersonalWorkstreamsState = {
    workstreams: [
      {
        id: "ui-work",
        name: "UI work",
        lifecycle: "active",
        color: null,
        orderKey: "n",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ],
    environments: [],
    assignmentsByThreadKey: new Map([
      [
        key,
        {
          threadId: thread.id,
          workstreamId: "ui-work",
          revision: 1,
          updatedAt: timestamp,
        },
      ],
    ]),
    pendingThreadKeys: new Set(),
    canCreate: true,
  };
  const registry = AtomRegistry.make();
  const state = Atom.make(initial);
  const controller: PersonalWorkstreamsController = {
    state,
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
  try {
    await using _screen = await render(
      <RegistryContext.Provider value={registry}>
        <WorkstreamPicker controller={controller} thread={thread} onClose={vi.fn()} />
      </RegistryContext.Provider>,
    );
    const dialog = page.getByRole("dialog", { name: "Move to Workstream" });
    const provenance = dialog.getByText(
      "Assigned automatically to UI work from a queued prompt. Choose another Workstream or remove it.",
    );
    await expect.element(provenance).not.toBeInTheDocument();
    await act(() => registry.set(state, { ...initial, autoAssignedThreadKeys: new Set([key]) }));
    await expect.element(provenance).toBeVisible();
    await act(() => registry.set(state, { ...initial, autoAssignedThreadKeys: new Set<string>() }));
    await expect.element(provenance).not.toBeInTheDocument();
  } finally {
    registry.dispose();
  }
});
