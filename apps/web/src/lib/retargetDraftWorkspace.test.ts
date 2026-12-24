/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { retargetDraftWorkspace } from "./retargetDraftWorkspace";

const state = vi.hoisted(() => ({
  project: null as EnvironmentProject | null,
  serverConfig: null as ServerConfig | null,
  projectFile: null as ProjectReadFileResult | null,
}));

vi.mock("../state/entities", () => ({
  readProject: () => state.project,
  readThreadShells: () => [],
}));

vi.mock("../state/environments", () => ({
  readEnvironment: () => (state.serverConfig ? { serverConfig: state.serverConfig } : null),
}));

vi.mock("../state/olderSettledShelf", () => ({
  readUnloadedThreadCount: () => 0,
}));

vi.mock(import("../components/files/projectFilesQueryState"), async (importOriginal) => ({
  ...(await importOriginal()),
  getProjectFileQueryAtom: () =>
    Atom.make(
      AsyncResult.success<ProjectReadFileResult>(
        state.projectFile ?? {
          relativePath: "t3.json",
          byteLength: 2,
          contents: "{}",
          truncated: false,
        },
      ),
    ),
}));

const environmentId = EnvironmentId.make("machine-b");
const projectId = ProjectId.make("project-1");
const projectRef = scopeProjectRef(environmentId, projectId);

function makeServerConfig(options?: {
  readonly conversationWorkspace?: boolean;
  readonly defaultThreadEnvMode?: "local" | "worktree" | null;
  readonly worktreeAllocation?: "on-write" | "eager";
  readonly newWorktreesStartFromOrigin?: boolean;
}): ServerConfig {
  return {
    environment: {
      environmentId,
      label: "Machine B",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.1.14",
      capabilities:
        options?.conversationWorkspace === undefined
          ? {}
          : { conversationWorkspace: options.conversationWorkspace },
    },
    auth: { policy: "loopback-browser" },
    cwd: "/workspace/project",
    keybindingsConfigPath: "/tmp/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: { logsDirectoryPath: "/tmp/logs" },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultThreadEnvMode: options?.defaultThreadEnvMode ?? null,
      worktreeAllocation: options?.worktreeAllocation ?? "on-write",
      newWorktreesStartFromOrigin: options?.newWorktreesStartFromOrigin ?? true,
    },
  } as unknown as ServerConfig;
}

beforeEach(() => {
  state.project = {
    id: projectId,
    environmentId,
    title: "Jones-Code",
    workspaceRoot: `/workspace/project-${Math.random().toString(36).slice(2)}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    scripts: [],
  };
  state.projectFile = {
    relativePath: "t3.json",
    byteLength: 2,
    contents: "{}",
    truncated: false,
  };
  state.serverConfig = makeServerConfig({ conversationWorkspace: true });
});

describe("retargetDraftWorkspace", () => {
  it("preserves on-write (auto) mode on capable environments when no default env mode override is set", async () => {
    const result = await retargetDraftWorkspace(
      { worktreePath: null },
      projectRef,
      new AbortController().signal,
    );
    expect(result).toEqual({ envMode: "auto", startFromOrigin: false });
  });

  it("falls back to local mode when the destination lacks conversationWorkspace capability", async () => {
    state.serverConfig = makeServerConfig({ conversationWorkspace: false });
    const result = await retargetDraftWorkspace(
      { worktreePath: null },
      projectRef,
      new AbortController().signal,
    );
    expect(result).toEqual({ envMode: "local", startFromOrigin: false });
  });

  it("respects explicit t3.json and eager worktreeAllocation settings on the destination", async () => {
    state.serverConfig = makeServerConfig({
      conversationWorkspace: true,
      worktreeAllocation: "eager",
    });
    const eager = await retargetDraftWorkspace(
      { worktreePath: null },
      projectRef,
      new AbortController().signal,
    );
    expect(eager).toEqual({ envMode: "local", startFromOrigin: false });

    state.serverConfig = makeServerConfig({
      conversationWorkspace: true,
      worktreeAllocation: "on-write",
    });
    state.projectFile = {
      relativePath: "t3.json",
      byteLength: 35,
      contents: '{"defaultThreadEnvMode":"worktree"}',
      truncated: false,
    };
    state.project = { ...state.project!, workspaceRoot: "/workspace/project-with-t3json" };
    const fromFile = await retargetDraftWorkspace(
      { worktreePath: null },
      projectRef,
      new AbortController().signal,
    );
    expect(fromFile).toEqual({ envMode: "worktree", startFromOrigin: true });
  });

  it("keeps explicit user workspace choices untouched", async () => {
    expect(
      await retargetDraftWorkspace(
        { workspaceExplicit: true, worktreePath: null },
        projectRef,
        new AbortController().signal,
      ),
    ).toEqual({});
  });
});
