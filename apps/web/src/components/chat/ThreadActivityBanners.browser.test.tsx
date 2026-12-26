import "~/index.css";
import { EnvironmentId, NodeId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import {
  backgroundWorkNowItems,
  childInputNowItem as childInputBannerItem,
} from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

it("opens each remote child's owning environment from its title and question or approval action", async () => {
  const question = makeThreadFixture({
    environmentId: EnvironmentId.make("remote-question-environment"),
    id: ThreadId.make("question-child"),
    title: "Question on remote A",
    hasPendingUserInput: true,
    hasPendingApprovals: false,
  });
  const approval = makeThreadFixture({
    environmentId: EnvironmentId.make("remote-approval-environment"),
    id: ThreadId.make("approval-child"),
    title: "Approval on remote B",
    hasPendingUserInput: false,
    hasPendingApprovals: true,
  });
  const openThread = vi.fn();
  const banner = (children: (typeof question)[]) => {
    const item = childInputBannerItem({
      childThreadInputs: children,
      parentAwaitingUser: false,
      onOpenThread: (threadId, environmentId) => openThread({ environmentId, threadId }),
    });
    return (
      <>
        {item?.description}
        {item?.actions}
      </>
    );
  };
  await using screen = await render(banner([question, approval]), { router: false });

  await screen.getByRole("button", { name: "Question on remote A", exact: true }).click();
  await screen.getByRole("button", { name: "Approval on remote B", exact: true }).click();
  await screen.getByRole("button", { name: "Open question", exact: true }).click();
  await screen.rerender(banner([approval, question]));
  await screen.getByRole("button", { name: "Open approval", exact: true }).click();

  expect(openThread.mock.calls).toEqual([
    [{ environmentId: "remote-question-environment", threadId: "question-child" }],
    [{ environmentId: "remote-approval-environment", threadId: "approval-child" }],
    [{ environmentId: "remote-question-environment", threadId: "question-child" }],
    [{ environmentId: "remote-approval-environment", threadId: "approval-child" }],
  ]);
});

it("keeps a child approval visible while its parent awaits an answer", async () => {
  const child = makeThreadFixture({
    id: ThreadId.make("approval-during-parent-question"),
    title: "Blocked planner",
    hasPendingApprovals: true,
  });
  const item = childInputBannerItem({
    childThreadInputs: [child],
    parentAwaitingUser: true,
    onOpenThread: vi.fn(),
  });
  await using screen = await render(
    <>
      {item?.title}
      {item?.actions}
    </>,
    { router: false },
  );
  await expect.element(screen.getByRole("button", { name: "Open approval" })).toBeVisible();
});

it("says a task sent to another computer still waits to be matched there", async () => {
  const itemId = TurnItemId.make("unmatched-item");
  const at = DateTime.makeUnsafe("2026-12-20T00:00:00Z");
  await using screen = await render(
    <ThreadNow
      attention={null}
      goal={null}
      work={
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("mac"),
          threadId: ThreadId.make("parent"),
          locale: undefined,
          tasks: [
            {
              taskId: "unmatched-task",
              nativeItemId: itemId,
              kind: "subagent",
              description: "Run the full suite",
              awaitingRemoteMatch: true,
            },
          ],
          turnItems: [
            {
              id: itemId,
              threadId: ThreadId.make("parent"),
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "waiting",
              title: "Run the full suite",
              startedAt: at,
              completedAt: null,
              updatedAt: at,
              type: "subagent",
              subagentId: NodeId.make("unmatched-task"),
              origin: "app_owned",
              driver: ProviderDriverKind.make("remote"),
              providerInstanceId: ProviderInstanceId.make("remote"),
              childThreadId: null,
              prompt: "",
              progress: "Remote launch reconciliation in Boat is on hold.",
              result: null,
            },
          ],
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread: () => undefined,
        }).background
      }
    />,
  );
  // The line cuts off its end at phone width, so the reason comes first.
  await expect
    .element(screen.getByText("Waiting to be matched with another computer Run the full suite"))
    .toBeVisible();
});
