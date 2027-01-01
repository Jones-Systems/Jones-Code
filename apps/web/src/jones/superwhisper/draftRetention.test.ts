/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { getSuperwhisperTargetKey } from "@t3tools/contracts/jones/superwhisper";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { AnyRouter } from "@tanstack/react-router";
import { draftHasUnsentWork } from "../../lib/draftHasUnsentWork";
import { pendingDraftWork } from "../../components/chat/pendingDraftWork";
import { pendingSends } from "../pendingSends/store";
import { MessageId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  composerTargetKey,
  composerDraftHasUserContent,
  DraftId,
  flushComposerDraftStorage,
  partializeComposerDraftStoreState,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { showThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { createNewThreadHandler } from "../../hooks/useHandleNewThread";
import { discardComposerDraft } from "../../lib/discardComposerDraft";
import { readPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import { moveDraftToProject } from "../../lib/moveDraftToProject";
import { armSuperwhisperTarget, cancelSuperwhisperArm } from "./armSuperwhisperTarget";
import { armFixture, bridgeFixture, projectFixture, providerId } from "./superwhisperTestFixtures";
import { getDesktopSuperwhisperBridge, useSuperwhisperStore } from "./superwhisperStore";

vi.mock("../../state/entities", async (original) => ({
  ...(await original<typeof import("../../state/entities")>()),
  readProjects: () => [],
  readThreadShell: () => null,
}));
vi.mock("../../lib/retargetDraftWorkspace", () => ({
  retargetDraftWorkspace: async () => ({}),
}));
vi.mock("../../hooks/showThreadUndoNotice", () => ({ showThreadUndoNotice: vi.fn() }));
vi.mock("./superwhisperStore", async (original) => ({
  ...(await original<typeof import("./superwhisperStore")>()),
  getDesktopSuperwhisperBridge: vi.fn(),
}));

const project = projectFixture();
const projectRef = scopeProjectRef(project.environmentId, project.id);
const draftId = DraftId.make("retained-superwhisper-draft");
const threadId = ThreadId.make("retained-superwhisper-thread");

beforeEach(() => {
  useComposerDraftStore.persist.clearStorage();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    promotedDraftRedirects: {},
    promotedRetainedDrafts: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  useSuperwhisperStore.getState().resetForTests();
  useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
    threadId,
    envMode: "worktree",
    worktreePath: "/workspace/picked-worktree",
    branch: "feature/keep",
    startFromOrigin: true,
    workspaceExplicit: true,
    runtimeMode: "full-access",
    interactionMode: "plan",
  });
});

afterEach(() => {
  useComposerDraftStore.persist.clearStorage();
  vi.clearAllMocks();
});

it("protects an otherwise empty side chat only while its recording, attachment or detached send is pending", () => {
  const target = { environmentId: project.environmentId, threadId };
  const other = { environmentId: EnvironmentId.make("other"), threadId };
  const check = (pending: boolean) => {
    expect(draftHasUnsentWork(target)).toBe(pending);
    expect(draftHasUnsentWork(other)).toBe(false);
  };
  check(false);
  const store = useSuperwhisperStore.getState();
  const recording = armFixture({ kind: "thread", ...target });
  const starting = Symbol();
  const key = getSuperwhisperTargetKey(recording.target);
  store.setPending(key, { phase: "starting", id: starting });
  check(true);
  store.upsertArm(recording);
  store.clearPending(key, starting);
  check(true);
  store.removeArm(recording.armId, "cancelled");
  check(false);
  const question = armFixture(
    { kind: "question", ...target, requestId: "request", questionId: "question" },
    "question-arm",
  );
  store.upsertArm(question);
  check(true);
  store.removeArm(question.armId, "cancelled");
  check(false);
  const workKey = composerTargetKey(target);
  pendingDraftWork.begin(workKey);
  try {
    check(true);
  } finally {
    pendingDraftWork.end(workKey);
  }
  check(false);
  const entry = pendingSends.admit(target.environmentId, threadId, {
    id: MessageId.make("side-message"),
    role: "user",
    text: "Waiting",
    streaming: false,
    runId: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  });
  try {
    check(true);
    pendingSends.issuing(entry);
    check(true);
    pendingSends.finish(entry, "unknown");
    check(true);
    pendingSends.finish(entry, "accepted");
    check(false);
  } finally {
    pendingSends.dismiss(entry);
  }
});

it("advances same-arm snapshots and refreshes metadata without regressing", async () => {
  const { bridge } = bridgeFixture();
  const status = await bridge.getStatus();
  const store = useSuperwhisperStore.getState();
  const armed = armFixture({ kind: "draft", draftId });
  const bound = { ...armed, state: "bound", boundFolderId: "folder" } as const;
  const named = { ...bound, modeName: "Default" };
  const delivering = { ...named, state: "delivering", deliveryId: "ready" } as const;
  store.upsertArm(armed);
  for (const arm of [bound, named, delivering]) {
    store.setStatus({ ...status, activeArms: [arm] });
    expect(useSuperwhisperStore.getState().armsById[arm.armId]).toEqual(arm);
  }
  store.upsertArm(bound, true);
  expect(useSuperwhisperStore.getState().armsById[armed.armId]).toEqual(delivering);
});

it("keeps live recording progress over a stale read but accepts a fresh return to bound", async () => {
  const { bridge } = bridgeFixture();
  const status = await bridge.getStatus();
  const store = useSuperwhisperStore.getState();
  const arm = armFixture({ kind: "draft", draftId });
  const stabilizing = { ...arm, state: "stabilizing" } as const;
  const bound = { ...arm, state: "bound" } as const;
  store.upsertArm(stabilizing);
  const stale = Promise.withResolvers<typeof status>();
  bridge.getStatus.mockReturnValueOnce(stale.promise);
  const reading = store.refreshStatus(bridge);
  store.upsertArm(bound);
  stale.resolve({ ...status, activeArms: [stabilizing] });
  await reading;
  expect(useSuperwhisperStore.getState().armsById[arm.armId]).toEqual(bound);

  store.upsertArm(stabilizing);
  bridge.getStatus.mockResolvedValueOnce({ ...status, activeArms: [bound] });
  await store.refreshStatus(bridge);
  expect(useSuperwhisperStore.getState().armsById[arm.armId]).toEqual(bound);
});

it("prunes only unchanged arms and ignores an older status response arriving last", async () => {
  const { bridge } = bridgeFixture();
  const status = await bridge.getStatus();
  const store = useSuperwhisperStore.getState();
  const stale = armFixture({ kind: "draft", draftId }, "stale");
  const fresh = armFixture({ kind: "draft", draftId: "fresh" }, "fresh");
  const updated = armFixture({ kind: "draft", draftId: "updated" }, "updated");
  store.upsertArm(stale);
  store.upsertArm(updated);
  const first = Promise.withResolvers<typeof status>();
  bridge.getStatus.mockReturnValueOnce(first.promise);
  const earlier = store.refreshStatus(bridge);
  const latest = store.refreshStatus(bridge);
  store.upsertArm(fresh);
  const bound = { ...updated, state: "bound" } as const;
  store.upsertArm(bound);
  await latest;
  first.resolve({ ...status, activeArms: [armFixture({ kind: "draft", draftId }, "old")] });
  await earlier;
  expect(useSuperwhisperStore.getState().armsById).toEqual({ fresh, updated: bound });
  expect(useSuperwhisperStore.getState().armIdByTargetKey).toEqual({
    "draft:fresh": "fresh",
    "draft:updated": "updated",
  });
});

it("rehydrates a displaced retained draft with its setup, options and modes", async () => {
  const store = useComposerDraftStore.getState();
  const selection = {
    instanceId: providerId,
    model: "gpt-5.5",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  store.setModelSelection(draftId, selection, { replaceOptions: true });
  store.setRuntimeMode(draftId, "full-access");
  store.setInteractionMode(draftId, "plan");
  store.setNewThreadWorkstream(draftId, "selected-workstream");
  store.retainDraftThread(draftId);
  const retained = store.getDraftSession(draftId);
  store.retainDraftThread(draftId);
  expect(store.getDraftSession(draftId)).toBe(retained);
  store.setProjectDraftThreadId(projectRef, DraftId.make("replacement"));
  expect(store.getDraftSession(draftId)).toBe(retained);
  expect(composerDraftHasUserContent(store.getComposerDraft(draftId))).toBe(false);
  const persisted = partializeComposerDraftStoreState(useComposerDraftStore.getState());
  expect(persisted.draftThreadsByThreadKey[draftId]).toMatchObject({
    retained: true,
    promotedTo: null,
    newThreadWorkstreamId: "selected-workstream",
  });
  expect(persisted.draftsByThreadKey[draftId]?.modelSelectionByProvider?.[providerId]).toEqual(
    selection,
  );
  flushComposerDraftStorage();
  await useComposerDraftStore.persist.rehydrate();
  expect(store.getDraftSession(draftId)).toEqual(retained);
  expect(store.getComposerDraft(draftId)).toMatchObject({
    prompt: "",
    runtimeMode: "full-access",
    interactionMode: "plan",
    modelSelectionByProvider: { [providerId]: selection },
  });
});

it.each(["mapped", "current-route"])(
  "opens a fresh draft when the retained draft is %s",
  async (source) => {
    const store = useComposerDraftStore.getState();
    store.retainDraftThread(draftId);
    if (source === "current-route") {
      // A draft can be open after its project's mapped draft was discarded in another view.
      useComposerDraftStore.setState({ logicalProjectDraftThreadKeyByLogicalProjectKey: {} });
    }
    const router = {
      state: { matches: [{ params: source === "current-route" ? { draftId } : {} }] },
      navigate: vi.fn(async () => undefined),
    };
    const open = createNewThreadHandler(router as unknown as AnyRouter);
    const fresh = await open(projectRef, { branch: "main", envMode: "local" });
    expect(fresh?.draftId).toBeDefined();
    expect(fresh?.draftId).not.toBe(draftId);
    expect(store.getDraftSession(draftId)).toMatchObject({
      retained: true,
      envMode: "worktree",
      branch: "feature/keep",
    });
    expect(router.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/draft/$draftId",
        params: { draftId: fresh?.draftId },
      }),
    );
  },
);

it("moves an empty retained draft and preserves retention through discard and undo", async () => {
  const store = useComposerDraftStore.getState();
  store.retainDraftThread(draftId);
  const destination = projectFixture(project.environmentId, "another-project");
  expect(moveDraftToProject(draftId, destination)).toBe(true);
  await readPendingWorkspaceDefault(draftId);
  expect(store.getDraftSession(draftId)).toMatchObject({
    projectId: destination.id,
    retained: true,
  });
  discardComposerDraft(draftId);
  expect(store.getDraftSession(draftId)).toBeNull();
  await vi.mocked(showThreadUndoNotice).mock.calls.at(-1)?.[0].undo();
  expect(store.getDraftSession(draftId)).toMatchObject({
    projectId: destination.id,
    retained: true,
  });
});

it("retains before the arm IPC settles and keeps the draft after cancellation", async () => {
  const { bridge } = bridgeFixture();
  vi.mocked(getDesktopSuperwhisperBridge).mockReturnValue(bridge);
  const target = { kind: "draft", draftId } as const;
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof bridge.arm>>>();
  bridge.arm.mockReturnValueOnce(pending.promise);
  const arming = armSuperwhisperTarget(target);
  const store = useComposerDraftStore.getState();
  expect(store.getDraftSession(draftId)).toMatchObject({ retained: true, promotedTo: null });
  expect(bridge.arm).toHaveBeenCalledExactlyOnceWith({ target, modeProfile: "auto" });
  pending.resolve(armFixture(target));
  await arming;
  await cancelSuperwhisperArm("arm-1");
  expect(useSuperwhisperStore.getState().armsById).toEqual({});
  expect(store.getDraftSession(draftId)?.retained).toBe(true);
});

it("retains an unretained draft when an active Superwhisper arm arrives via event or status sync", async () => {
  const { bridge } = bridgeFixture();
  const status = await bridge.getStatus();
  const store = useComposerDraftStore.getState();
  expect(store.getDraftSession(draftId)?.retained).toBeUndefined();

  const arm = { ...armFixture({ kind: "draft", draftId }, "synced-arm"), state: "bound" as const };
  useSuperwhisperStore.getState().setStatus({ ...status, activeArms: [arm] });
  expect(useComposerDraftStore.getState().getDraftSession(draftId)?.retained).toBe(true);

  const secondDraftId = DraftId.make("event-retained-superwhisper-draft");
  store.setProjectDraftThreadId(projectRef, secondDraftId, {
    threadId: ThreadId.make("event-retained-superwhisper-thread"),
  });
  expect(useComposerDraftStore.getState().getDraftSession(secondDraftId)?.retained).toBeUndefined();

  useSuperwhisperStore
    .getState()
    .upsertArm(armFixture({ kind: "draft", draftId: secondDraftId }, "event-arm"));
  expect(useComposerDraftStore.getState().getDraftSession(secondDraftId)?.retained).toBe(true);
});
