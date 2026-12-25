/* oxlint-disable t3code/no-mock-soup-in-tests -- the server connection and the phone's native views are replaced; the prompt and the request are real. */
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

const { requests } = vi.hoisted(() => ({ requests: [] as object[] }));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: (async (_registry: unknown, command: unknown, input: object) => {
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
vi.mock("../../state/threads.ts", () => ({}));
vi.mock("../../state/vcs.ts", () => ({
  vcsActionManager: { runStackedAction: () => "stacked action" },
  vcsEnvironment: { refreshStatus: "refresh" },
}));
vi.mock("../../ui/uikit.ts", () => ({
  hideToast: () => {},
  showAlert: () => {},
  showToast: () => {},
}));

import { runThreadGitActionWithPrompt } from "../../features/thread/git/threadGit.ts";

it("sends the branch it shows with the action", async () => {
  const navigation = { getState: () => ({ index: 0, routes: [] }) } as never;
  await runThreadGitActionWithPrompt(
    navigation,
    {
      target: {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        cwd: "/repo",
        workspaceRoot: "/repo",
        worktreePath: null,
        branch: "topic",
        projectId: "project",
      },
      status: { refName: "topic", isDefaultRef: false } as unknown as VcsStatusResult,
      canWrite: true,
      canChangeBranch: true,
    },
    { action: "push" },
  );

  expect(requests).toEqual([expect.objectContaining({ action: "push", expectedBranch: "topic" })]);
});
