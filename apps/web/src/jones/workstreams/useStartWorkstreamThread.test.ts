/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import type {
  PersonalWorkstreamsState,
  PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { Project } from "../../types";
import { useStartWorkstreamThread } from "./useStartWorkstreamThread";

const fixtures = vi.hoisted(() => ({
  primaryId: "env-primary",
  projectEnvId: "env-project",
  openScratchProject: vi.fn(),
  handleNewThread: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ state: { location: { href: "/" } } }),
}));
vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => fixtures.primaryId,
}));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => new Set([fixtures.primaryId, fixtures.projectEnvId]),
}));
vi.mock("../../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchWorkspaceRootFor: (id: string) => (id === fixtures.primaryId ? "/test/scratch" : null),
    openScratchProject: fixtures.openScratchProject,
  }),
}));

const primaryId = EnvironmentId.make(fixtures.primaryId);
const projectEnvId = EnvironmentId.make(fixtures.projectEnvId);
const project = {
  id: ProjectId.make("fixture-project"),
  environmentId: projectEnvId,
  archivedAt: null,
  title: "Fixture Project",
  workspaceRoot: "/test/project",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-11-12T12:00:00.000Z",
  updatedAt: "2026-11-12T12:00:00.000Z",
};
const recentProject = {
  ...project,
  id: ProjectId.make("recent-project"),
  environmentId: primaryId,
  title: "Recent Project",
  workspaceRoot: "/test/recent",
};
const recentRef = scopeProjectRef(recentProject.environmentId, recentProject.id);
const projectRef = scopeProjectRef(project.environmentId, project.id);
function projectGroups(...projects: Project[]) {
  return buildSidebarProjectSnapshots({
    projects,
    settings: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
    primaryEnvironmentId: primaryId,
    resolveEnvironmentLabel: (id) => id,
  });
}
const [projectGroup] = projectGroups(project);
const [recentGroup] = projectGroups(recentProject);
if (!projectGroup || !recentGroup) throw new Error("Expected groups for the test projects.");
const scratch = { id: ProjectId.make("fixture-scratch"), environmentId: primaryId };
const workstream: PersonalWorkstreamView = {
  id: "fixture-workstream",
  name: "Fixture",
  lifecycle: "active",
  color: null,
  orderKey: "a",
  createdAt: "2026-11-12T12:00:00.000Z",
  updatedAt: "2026-11-12T12:00:00.000Z",
};
const state: PersonalWorkstreamsState = {
  workstreams: [workstream],
  environments: [primaryId, projectEnvId].map((environmentId) => ({
    environmentId,
    status: "ready",
    confirmed: true,
    workstreamCount: 1,
  })),
  assignmentsByThreadKey: new Map(),
  pendingThreadKeys: new Set(),
  canCreate: true,
};
const linkedWorkstream: PersonalWorkstreamView = {
  ...workstream,
  nameIcon: { projectKey: projectGroup.projectKey, updatedAt: workstream.updatedAt },
};
const readOnlyState: PersonalWorkstreamsState = {
  ...state,
  environments: state.environments.map((environment) =>
    environment.environmentId === projectEnvId
      ? { ...environment, status: "read_only" }
      : environment,
  ),
};

function expectProjectAction(
  action: ReturnType<ReturnType<typeof useStartWorkstreamThread>>,
  ref: typeof projectRef,
  label: string,
) {
  if (!("run" in action)) throw new Error(action.disabledReason);
  expect(action.targetLabel).toBe(label);
  action.run();
  expect(fixtures.openScratchProject).not.toHaveBeenCalled();
  expect(fixtures.handleNewThread).toHaveBeenCalledExactlyOnceWith(ref, {
    workstreamId: workstream.id,
  });
}

describe("Workstream new-thread targets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixtures.openScratchProject.mockResolvedValue(scratch);
    fixtures.handleNewThread.mockResolvedValue(null);
  });

  it("uses the linked icon project ahead of the recent project on the current environment", () => {
    const getAction = useStartWorkstreamThread(
      [projectGroup, recentGroup],
      state,
      primaryId,
      fixtures.handleNewThread,
      [recentRef],
    );
    expectProjectAction(getAction(linkedWorkstream), projectRef, projectGroup.displayName);
  });

  it("uses the first ready project ref for an unlinked Workstream", () => {
    const getAction = useStartWorkstreamThread(
      [projectGroup, recentGroup],
      state,
      primaryId,
      fixtures.handleNewThread,
      [null, projectRef, recentRef],
    );
    expectProjectAction(getAction(workstream), projectRef, projectGroup.displayName);
  });

  it.each(["read-only", "archived"])(
    "skips a %s ref and uses the next ready project",
    (blocked) => {
      const groups = projectGroups({
        ...project,
        archivedAt: blocked === "archived" ? workstream.updatedAt : null,
      });
      const getAction = useStartWorkstreamThread(
        [...groups, recentGroup],
        blocked === "read-only" ? readOnlyState : state,
        projectEnvId,
        fixtures.handleNewThread,
        [projectRef, recentRef],
      );
      expectProjectAction(getAction(workstream), recentRef, recentGroup.displayName);
    },
  );

  const repositoryIdentity = {
    canonicalKey: "github.com/example/fixture",
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: "https://github.com/example/fixture.git",
    },
    provider: SourceControlProviderKind.make("github"),
    owner: "example",
    name: "fixture",
    displayName: "Fixture Repository",
  };
  const [sharedGroup] = projectGroups(
    { ...project, repositoryIdentity },
    { ...recentProject, repositoryIdentity },
  );
  if (!sharedGroup) throw new Error("Expected a group for both repository copies.");

  it("uses the ready sibling of a read-only recent project", () => {
    const getAction = useStartWorkstreamThread(
      [sharedGroup],
      readOnlyState,
      projectEnvId,
      fixtures.handleNewThread,
      [projectRef],
    );
    expectProjectAction(getAction(workstream), recentRef, sharedGroup.displayName);
  });

  it.each([true, false])(
    "prefers the linked copy on the recent environment (exact ref: %s)",
    (exact) => {
      const getAction = useStartWorkstreamThread(
        [sharedGroup],
        state,
        primaryId,
        fixtures.handleNewThread,
        [null, exact ? projectRef : scopeProjectRef(projectEnvId, ProjectId.make("other-project"))],
      );
      expectProjectAction(
        getAction({
          ...linkedWorkstream,
          nameIcon: { projectKey: sharedGroup.projectKey, updatedAt: workstream.updatedAt },
        }),
        projectRef,
        sharedGroup.displayName,
      );
    },
  );

  it("opens a No project draft with the Workstream selected when recent projects are read only", async () => {
    const getAction = useStartWorkstreamThread(
      [projectGroup],
      readOnlyState,
      projectEnvId,
      fixtures.handleNewThread,
      [projectRef],
    );
    const action = getAction(workstream);
    if (!("run" in action)) throw new Error(action.disabledReason);
    expect(action.targetLabel).toBe("No project");
    action.run();

    expect(fixtures.openScratchProject).toHaveBeenCalledExactlyOnceWith(primaryId);
    await vi.waitFor(() =>
      expect(fixtures.handleNewThread).toHaveBeenCalledExactlyOnceWith(
        { environmentId: primaryId, projectId: scratch.id },
        { workstreamId: workstream.id },
      ),
    );
  });

  it("keeps a read-only linked project disabled even when a fallback is writable", () => {
    const getAction = useStartWorkstreamThread(
      [projectGroup, recentGroup],
      readOnlyState,
      primaryId,
      fixtures.handleNewThread,
      [recentRef],
    );
    expect(getAction(linkedWorkstream)).toEqual({
      disabledReason: "Open the linked project on a writable environment.",
    });
  });

  it("disables an unlinked Workstream when neither a project nor scratch is writable", () => {
    const getAction = useStartWorkstreamThread(
      [projectGroup],
      {
        ...readOnlyState,
        environments: readOnlyState.environments.filter((env) => env.environmentId !== primaryId),
      },
      projectEnvId,
      fixtures.handleNewThread,
      [projectRef],
    );
    expect(getAction(workstream)).toEqual({
      disabledReason: "Open a project on a writable environment.",
    });
  });
});
