/* oxlint-disable t3code/no-mock-soup-in-tests -- the menu reads its thread and grants from the phone's stores; the action it sends is what this checks. */
import type { VcsStatusResult } from "@t3tools/contracts/git";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: () => {} }) }));
vi.mock("../../components/ui/Dialog", () => ({ alert: () => {} }));
vi.mock("../../native/useOpenPullRequest", () => ({ useOpenPullRequest: () => async () => true }));
vi.mock("../../state/entities", () => ({ useThreadShell: () => null }));
vi.mock("../../state/pull-request-observations", () => ({
  useReconciledThreadPullRequests: () => [],
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteEnvironmentRuntime: () => null,
}));
vi.mock("../../features/pull-requests/pullRequestGlyphs", () => ({ PullRequestGlyph: {} }));
vi.mock("../../features/terminal/terminalMenu", () => ({ buildThreadTerminalMenu: () => null }));

import {
  type ThreadGitMenuProps,
  useThreadGitMenuDefinition,
} from "../../features/threads/ThreadGitControls";

it("sends the branch it shows with the quick action", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const ran: object[] = [];
  let menu: ReturnType<typeof useThreadGitMenuDefinition> = null;
  const gitStatus = {
    isRepo: true,
    refName: "topic",
    isDefaultRef: false,
    hasPrimaryRemote: true,
    hasUpstream: true,
    hasWorkingTreeChanges: true,
    workingTree: { files: [], insertions: 1, deletions: 0 },
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  } as unknown as VcsStatusResult;
  const props: ThreadGitMenuProps = {
    environmentId: "environment",
    threadId: "thread",
    currentBranch: "topic",
    gitStatus,
    gitOperationLabel: null,
    onPull: async () => {},
    onRunAction: async (input) => {
      ran.push(input);
      return null;
    },
  };
  function Menu() {
    menu = useThreadGitMenuDefinition(props);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Menu />));

  const quickAction = menu!.items.find((item) => item.id === "git-quick-action")!;
  await act(async () => (quickAction as { onPress: () => void }).onPress());
  await act(async () => root.unmount());

  expect(ran).toEqual([{ action: expect.stringContaining("commit"), expectedBranch: "topic" }]);
});
