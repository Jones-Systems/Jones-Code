import type {
  PersonalWorkstreamsState,
  PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildProjectActionItems,
  buildThreadActionItems,
  filterCommandPaletteGroups,
  type CommandPaletteActionItem,
} from "../../components/CommandPalette.logic";
import { makeThreadFixture } from "../../test-fixtures";
import {
  buildWorkstreamCommandPaletteGroups,
  getWorkstreamCommandPalettePlaceholder,
} from "./useWorkstreamCommandPaletteGroups";
import { workstreamSidebarButtonSelector } from "./workstreamSidebarFocus";

const ENV_ID = EnvironmentId.make("env-local");
const PROJECT_ID = ProjectId.make("project-1");
const NOW_MS = Date.parse("2026-12-14T20:00:00.000Z");

function makeWorkstream(
  overrides: Partial<PersonalWorkstreamView> & Pick<PersonalWorkstreamView, "id" | "name">,
): PersonalWorkstreamView {
  return {
    lifecycle: "active",
    color: null,
    orderKey: "n",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeWorkstreamState(
  workstreams: readonly PersonalWorkstreamView[],
  overrides: Partial<PersonalWorkstreamsState> = {},
): PersonalWorkstreamsState {
  return {
    workstreams,
    environments: [
      {
        environmentId: ENV_ID,
        status: "ready",
        confirmed: true,
        workstreamCount: workstreams.length,
      },
    ],
    assignmentsByThreadKey: new Map(),
    pendingThreadKeys: new Set(),
    canCreate: true,
    ...overrides,
  };
}

function makeAction(value: string, title: string): CommandPaletteActionItem {
  return {
    kind: "action",
    value,
    searchTerms: [title],
    title,
    icon: null,
    run: async () => undefined,
  };
}

function makeThread(id: string, title: string) {
  return makeThreadFixture({
    id: ThreadId.make(id),
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    title,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-12-10T00:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
  });
}

describe("buildWorkstreamCommandPaletteGroups", () => {
  it("ranks matching workstreams first ahead of actions, threads, projects, and settings on equal match classes", () => {
    const state = makeWorkstreamState([
      makeWorkstream({ id: "ws-billing", name: "Billing Redesign" }),
      makeWorkstream({ id: "ws-mobile", name: "Mobile" }),
    ]);
    const leadingSearchGroups = buildWorkstreamCommandPaletteGroups({
      state,
      searching: true,
      nowMs: NOW_MS,
      onSelectWorkstream: vi.fn(),
    });
    const threadSearchItems = buildThreadActionItems({
      threads: [
        makeThread("thread-billing", "Billing retry cleanup"),
        makeThread("thread-mobile", "Mobile"),
      ],
      projectByKey: new Map(),
      icon: null,
      runThread: async () => undefined,
    });
    const projectSearchItems = buildProjectActionItems({
      projects: [
        {
          id: PROJECT_ID,
          environmentId: ENV_ID,
          title: "Billing Service",
          displayName: "Billing Service",
          workspaceRoot: "/work/billing-service",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      valuePrefix: "project",
      icon: () => null,
      runProject: async () => undefined,
    });
    const activeGroups = [
      {
        value: "actions",
        label: "Actions",
        items: [makeAction("action:billing", "Billing portal")],
      },
    ];
    const settingsSearchItems = [makeAction("setting:billing", "Billing preferences")];

    const prefixGroups = filterCommandPaletteGroups({
      activeGroups,
      leadingSearchGroups,
      query: "bill",
      isInSubmenu: false,
      projectSearchItems,
      settingsSearchItems,
      threadSearchItems,
      now: NOW_MS,
    });
    expect(prefixGroups.map((group) => group.label)).toEqual([
      "Workstreams",
      "Actions",
      "Threads",
      "Projects",
      "Settings",
    ]);
    expect(prefixGroups[0]?.items.map((item) => item.value)).toEqual(["workstream:ws-billing"]);

    const exactGroups = filterCommandPaletteGroups({
      activeGroups,
      leadingSearchGroups,
      query: "mobile",
      isInSubmenu: false,
      projectSearchItems,
      settingsSearchItems,
      threadSearchItems,
      now: NOW_MS,
    });
    expect(exactGroups.map((group) => group.label)).toEqual(["Workstreams", "Threads"]);
    expect(exactGroups[0]?.items.map((item) => item.value)).toEqual(["workstream:ws-mobile"]);

    const typoGroups = filterCommandPaletteGroups({
      activeGroups,
      leadingSearchGroups,
      query: "bililng",
      isInSubmenu: false,
      projectSearchItems,
      settingsSearchItems,
      threadSearchItems,
      now: NOW_MS,
    });
    expect(typoGroups[0]?.label).toBe("Workstreams");
    expect(typoGroups[0]?.items.map((item) => item.value)).toEqual(["workstream:ws-billing"]);
  });

  it("omits workstreams on empty query and actions-only (>query) searches", () => {
    const state = makeWorkstreamState([makeWorkstream({ id: "ws-new", name: "New Launch" })]);
    const leadingSearchGroups = buildWorkstreamCommandPaletteGroups({
      state,
      searching: true,
      nowMs: NOW_MS,
      onSelectWorkstream: vi.fn(),
    });
    const activeGroups = [
      { value: "actions", label: "Actions", items: [makeAction("action:new", "New thread")] },
      {
        value: "recent-threads",
        label: "Recent Threads",
        items: [makeAction("thread:recent", "Recent item")],
      },
    ];

    const emptyQueryGroups = filterCommandPaletteGroups({
      activeGroups,
      leadingSearchGroups,
      query: "",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
      now: NOW_MS,
    });
    expect(emptyQueryGroups.map((group) => group.value)).toEqual(["actions", "recent-threads"]);

    const actionsOnlyGroups = filterCommandPaletteGroups({
      activeGroups,
      leadingSearchGroups,
      query: ">new",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
      now: NOW_MS,
    });
    expect(actionsOnlyGroups.map((group) => group.value)).toEqual(["actions"]);
  });

  it("includes open and snoozed workstreams, excludes closed and disabled environments, and describes status", () => {
    const state = makeWorkstreamState([
      makeWorkstream({ id: "ws-active", name: "Active Stream", lifecycle: "active" }),
      makeWorkstream({ id: "ws-paused", name: "Paused Stream", lifecycle: "paused" }),
      makeWorkstream({ id: "ws-planned", name: "Planned Stream", lifecycle: "planned" }),
      makeWorkstream({ id: "ws-deferred", name: "Deferred Stream", lifecycle: "deferred" }),
      makeWorkstream({
        id: "ws-snoozed",
        name: "Snoozed Stream",
        lifecycle: "active",
        snoozedAt: "2026-12-14T19:00:00.000Z",
        snoozedUntil: "2026-12-15T14:00:00.000Z",
      }),
      makeWorkstream({ id: "ws-completed", name: "Completed Stream", lifecycle: "completed" }),
      makeWorkstream({ id: "ws-abandoned", name: "Abandoned Stream", lifecycle: "abandoned" }),
    ]);

    const groups = buildWorkstreamCommandPaletteGroups({
      state,
      searching: true,
      nowMs: NOW_MS,
      onSelectWorkstream: vi.fn(),
    });
    expect(groups).toHaveLength(1);
    expect(
      groups[0]?.items.map((item) => ({
        value: item.value,
        description: item.description,
      })),
    ).toEqual([
      { value: "workstream:ws-active", description: "Focus in sidebar" },
      { value: "workstream:ws-paused", description: "Paused" },
      { value: "workstream:ws-planned", description: "Planned" },
      { value: "workstream:ws-deferred", description: "Deferred" },
      { value: "workstream:ws-snoozed", description: "Snoozed" },
    ]);

    const disabledState = makeWorkstreamState(state.workstreams, {
      environments: [
        { environmentId: ENV_ID, status: "update_required", confirmed: true, workstreamCount: 0 },
      ],
    });
    expect(
      buildWorkstreamCommandPaletteGroups({
        state: disabledState,
        searching: true,
        nowMs: NOW_MS,
        onSelectWorkstream: vi.fn(),
      }),
    ).toEqual([]);
  });

  it("uses the workstream placeholder only in root mode when searchable workstreams exist", () => {
    expect(getWorkstreamCommandPalettePlaceholder("root", true)).toBe(
      "Search commands, workstreams, projects, and threads...",
    );
    expect(getWorkstreamCommandPalettePlaceholder("root", false)).toBeNull();
    expect(getWorkstreamCommandPalettePlaceholder("submenu", true)).toBeNull();
    expect(getWorkstreamCommandPalettePlaceholder("root-browse", true)).toBeNull();
  });

  it("builds an escaped sidebar button selector for open and snoozed workstreams", () => {
    expect(workstreamSidebarButtonSelector('ws:"quoted"')).toBe(
      '[data-workstream-group-slot="ws:\\"quoted\\""] [data-workstream-header] button, [data-snoozed-workstream-id="ws:\\"quoted\\""] button',
    );
  });
});
