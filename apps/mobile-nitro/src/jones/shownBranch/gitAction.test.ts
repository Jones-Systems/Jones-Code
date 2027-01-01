/* oxlint-disable t3code/no-mock-soup-in-tests -- the server connection and the phone's native views are replaced; the prompt and the request are real. */
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

const { requests } = vi.hoisted(() => ({ requests: [] as object[] }));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: (async (_registry: unknown, command: unknown, input: object) => {
    if (command === "local branches") {
      return AsyncResult.success({ refs: [{ name: "main" }], nextCursor: null });
    }
    if (command === "create branch") {
      const { refName } = (input as { input: { refName: string } }).input;
      return AsyncResult.success({ refName });
    }
    if (command !== "stacked action") return AsyncResult.success(undefined);
    requests.push(input);
    return AsyncResult.success({
      branch: { status: "skipped_not_requested" },
      toast: { title: "Pushed", description: "", cta: { kind: "none" } },
    });
  }) as never,
}));
vi.mock("../../platform/native.ts", () => ({ openUrl: () => {}, randomUUID: () => "action" }));
vi.mock("../../i18n/messages.ts", () => ({ m: String, useMessages: () => String }));
vi.mock("../../state/forge.ts", () => ({ commandError: String, formatQueryError: String }));
vi.mock("../../state/optionalAtom.ts", () => ({ useOptionalAtomValue: () => null }));
vi.mock("../../state/registry.ts", () => ({ appAtomRegistry: {} }));
vi.mock("../../state/server.ts", () => ({
  serverEnvironment: {},
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/threadList.ts", () => ({ workspaceConnections: {} }));
vi.mock("../../state/threads.ts", () => ({ threadEnvironment: {} }));
vi.mock("../../state/vcs.ts", () => ({
  vcsActionManager: {
    runStackedAction: () => "stacked action",
    track: (_registry: unknown, _target: unknown, _shown: unknown, run: () => unknown) => run(),
  },
  vcsEnvironment: {
    createRef: "create branch",
    readRefs: "local branches",
    refreshStatus: "refresh",
  },
}));
vi.mock("../../ui/uikit.ts", () => ({
  hideToast: () => {},
  showAlert: () => {},
  showToast: () => () => {},
}));

import {
  continueDefaultBranchAction,
  runThreadGitActionWithPrompt,
} from "../../features/thread/git/threadGit.ts";

const navigation = { getState: () => ({ index: 0, routes: [] }) } as never;

function setup(branch: string, isDefaultRef: boolean) {
  requests.length = 0;
  return {
    target: {
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      cwd: "/repo",
      workspaceRoot: "/repo",
      worktreePath: null,
      branch,
      projectId: "project",
    },
    status: { refName: branch, isDefaultRef } as unknown as VcsStatusResult,
    canWrite: true,
    canChangeBranch: true,
  };
}

it("sends the branch it shows with the action", async () => {
  await runThreadGitActionWithPrompt(navigation, setup("topic", false), { action: "push" });

  expect(requests).toEqual([expect.objectContaining({ action: "push", expectedBranch: "topic" })]);
});

it("pushes only the feature branch it just created", async () => {
  await continueDefaultBranchAction(navigation, setup("main", true), "push", true, "main");

  expect(requests).toEqual([
    expect.objectContaining({ action: "push", expectedBranch: expect.stringMatching(/feature/) }),
  ]);
});

it("commits to a new feature branch only from the branch it shows", async () => {
  await continueDefaultBranchAction(navigation, setup("main", true), "commit_push", true, "main");

  expect(requests).toEqual([
    expect.objectContaining({ featureBranch: true, expectedBranch: "main" }),
  ]);
});
