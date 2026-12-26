import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as entities from "../../state/entities";
import { previewEnvironment } from "../../state/preview";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { reconcilePreviewServerSessions, resetPreviewStateForTests } from "../../previewStateStore";
import { useRightPanelStore, selectThreadRightPanelState } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { showBackgroundAgentTabOr } from "./agentTabs";

const ref = { environmentId: EnvironmentId.make("remote"), threadId: ThreadId.make("thread") };
const list = { serverEpoch: "epoch", revision: 1, sessions: [] };
const tab = {
  threadId: ref.threadId,
  tabId: "hidden",
  automationOwner: "agent",
  reveal: false,
  navStatus: { _tag: "Idle" },
  runtime: "server",
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-12-25T00:00:00Z",
} as const;
beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(entities, "readEnvironmentSupportsServerBrowser").mockReturnValue(true);
  resetPreviewStateForTests();
  useRightPanelStore.setState({ byThreadKey: {} });
  reconcilePreviewServerSessions(ref, list);
});
it("refreshes an already loaded empty list before opening a blank tab", async () => {
  const blank = vi.fn();
  let cached = true;
  const query = Atom.make(() =>
    AsyncResult.success(cached ? list : { ...list, revision: 2, sessions: [tab] }),
  );
  vi.spyOn(previewEnvironment, "list").mockReturnValue(query);
  using _mounted = { [Symbol.dispose]: appAtomRegistry.mount(query) };
  expect(appAtomRegistry.get(query)).toMatchObject({ value: list });
  cached = false;
  await showBackgroundAgentTabOr(ref, blank);
  expect(blank).not.toHaveBeenCalled();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).activeSurfaceId,
  ).toBe("browser:hidden");
  await showBackgroundAgentTabOr(ref, blank);
  expect(blank).toHaveBeenCalledOnce();
});
it("keeps a new event that overtook the refreshed list", async () => {
  reconcilePreviewServerSessions(ref, { ...list, revision: 3, sessions: [tab] });
  vi.spyOn(previewEnvironment, "list").mockReturnValue(
    Atom.make(AsyncResult.success({ ...list, revision: 2 })),
  );
  const blank = vi.fn();
  await showBackgroundAgentTabOr(ref, blank);
  expect(blank).not.toHaveBeenCalled();
});
