import {
  CommandId,
  EnvironmentId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  ThreadMonitorAction,
  ThreadMonitorActionResult,
  ThreadMonitorPeerIntent,
  ThreadMonitorRow,
} from "@t3tools/contracts/jones/desktopThreadMonitor";
import { monitorDraftKey, monitorThreadKey } from "@t3tools/client-runtime/jones/thread-monitor";
import { describe, expect, it } from "vite-plus/test";
import { MonitorPeerStore } from "./peerStore";
import { monitorSnapshot } from "./snapshots";
import { emptyCounts, MonitorStore, refOf } from "./store";
import { testEnvironment, testRow } from "./fixtures.test-support";
import { emptyMonitorViewState } from "./viewState";

function setup() {
  const intents: ThreadMonitorPeerIntent[] = [];
  const peer = new MonitorPeerStore(async (intent) => {
    intents.push(intent);
  });
  peer.receive({ type: "reset", publisherGeneration: "generation" });
  return { peer, intents };
}

function acceptedDraft(
  action: Extract<ThreadMonitorAction, { draftRevision: number }>,
): ThreadMonitorActionResult {
  return {
    ...refOf(action),
    type: "actionResult",
    actionId: action.actionId,
    commandId: action.commandId,
    status: "accepted",
    reason: null,
    submittedDraftRevision: action.draftRevision,
  };
}

function snapshot(
  peer: MonitorPeerStore,
  rows: readonly ThreadMonitorRow[],
  environment = testEnvironment,
  counts = { ...emptyCounts(), waiting: rows.length },
) {
  for (const frame of monitorSnapshot({
    publisherGeneration: "generation",
    revision: Math.max(1, peer.viewRevision + 1),
    environments: [environment],
    rows,
    counts,
  }))
    peer.receive(frame);
}

describe("monitor peer atomic snapshots and retirement", () => {
  it("keeps a legacy sender replay usable when an older broker rejects the opt-in request", async () => {
    const peer = new MonitorPeerStore(async () => {
      throw new Error("Legacy strict decoder rejects the optional request");
    });
    peer.receive({ type: "reset", publisherGeneration: "generation" });
    snapshot(peer, [testRow()]);
    await Promise.resolve();
    expect(peer.countsReady).toBe(true);
    expect(peer.rows.size).toBe(1);
    expect(peer.error).toBeNull();
  });
  it("hydrates exact replayed Restore identity without inferring old unknown results or regressing outcomes", () => {
    const { peer, intents } = setup();
    const row = testRow();
    snapshot(peer, []);
    expect(intents).toContainEqual({
      type: "requestSnapshot",
      restoreIdentityReplay: { publisherGeneration: "generation" },
    });
    const result = {
      ...refOf(row),
      type: "actionResult" as const,
      actionId: "restore",
      commandId: CommandId.make("restore-command"),
      status: "unknown" as const,
      reason: null,
    };
    const restoreIdentity = {
      type: "restore" as const,
      settleCommandId: CommandId.make("settle-command"),
    };
    peer.receive(result);
    expect(peer.actions.size).toBe(0);
    peer.receive({ ...result, restoreIdentity });
    const expected = {
      ...refOf(row),
      type: "restore",
      actionId: result.actionId,
      commandId: result.commandId,
      settleCommandId: restoreIdentity.settleCommandId,
    };
    expect(peer.actions.get(result.actionId)).toEqual(expected);
    expect(peer.retainedRows.size).toBe(0);
    for (const patch of [
      { commandId: CommandId.make("other-command") },
      { threadId: ThreadId.make("other-thread") },
      { environmentEpoch: 1 },
      { publisherGeneration: "other-generation" },
      { restoreIdentity: { ...restoreIdentity, settleCommandId: CommandId.make("other-settle") } },
    ])
      peer.receive({ ...result, restoreIdentity, ...patch });
    expect(peer.actions.get(result.actionId)).toEqual(expected);
    expect(peer.results.get(result.actionId)).toEqual({ ...result, restoreIdentity });
    peer.receive({ ...result, status: "pending", restoreIdentity });
    expect(peer.results.get(result.actionId)?.status).toBe("unknown");
    peer.receive({ ...result, status: "accepted" });
    peer.receive({ ...result, restoreIdentity });
    expect(peer.results.get(result.actionId)?.status).toBe("accepted");
    peer.receive({ ...testEnvironment, type: "invalidateEnvironment", requestId: "retire" });
    peer.receive({ ...result, restoreIdentity });
    expect(peer.actions.size).toBe(0);
    expect(peer.results.size).toBe(0);
    snapshot(peer, [], { ...testEnvironment, environmentEpoch: 1 });
    peer.receive({ ...result, restoreIdentity });
    expect(peer.actions.size).toBe(0);
    peer.receive({ type: "reset", publisherGeneration: "next-generation" });
    peer.receive({ ...result, restoreIdentity });
    expect(peer.actions.size).toBe(0);
  });
  it("retains an active expired row outside the cohort until handoff or authoritative retirement", () => {
    const { peer } = setup();
    const row = testRow({ group: "done", status: "completed" });
    const key = monitorThreadKey(row);
    const showDone = (rows: ThreadMonitorRow[]) =>
      snapshot(peer, rows, testEnvironment, { ...emptyCounts(), done: rows.length });
    showDone([row]);
    const initial = peer.getSnapshot();
    expect(peer.getSnapshot()).toBe(initial);
    peer.setQuick(key);
    peer.edit({ ...peer.draft(row), revision: 1, text: "unsent after expiry" });
    showDone([]);
    expect(peer.counts.done).toBe(0);
    expect(peer.rows.has(key)).toBe(false);
    expect(initial.rows.get(key)).toEqual(row);
    expect(initial.quick).toBeNull();
    expect(peer.getSnapshot()).not.toBe(initial);
    expect(peer.getSnapshot().rows.has(key)).toBe(false);
    expect(peer.retainedRows.get(key)).toEqual(row);
    expect(peer.quick).toBe(key);
    expect(peer.draft(row).text).toBe("unsent after expiry");
    peer.select(row);
    peer.setQuick(null);
    expect(peer.retainedRows.get(key)).toEqual(row);
    peer.release();
    expect(peer.retainedRows.has(key)).toBe(false);
    expect(peer.draft(row).text).toBe("unsent after expiry");
    showDone([row]);
    peer.setQuick(key);
    showDone([]);
    peer.receive({ ...testEnvironment, type: "invalidateEnvironment", requestId: "retire" });
    expect(peer.retainedRows.size).toBe(0);
    expect(peer.quick).toBeNull();
    expect(peer.drafts.size).toBe(0);
    peer.setQuick(key);
    expect(peer.quick).toBeNull();
  });
  it("applies authoritative presentation once and leaves local edits out of the replay snapshot", () => {
    const { peer, intents } = setup();
    const row = testRow();
    snapshot(peer, [row]);
    const saved = {
      ...emptyMonitorViewState("generation"),
      revision: 8,
      collapsed: { needsYou: true, working: false, waiting: false, done: true },
      editor: { ref: refOf(row), quick: true, focused: true, selectionStart: 2, selectionEnd: 4 },
    };
    peer.receive({ type: "viewState", state: saved });
    const applyVersion = peer.viewStateApplyVersion;
    expect(peer.quick).toBe(monitorThreadKey(row));
    expect(peer.expanded).toBe(true);
    expect(peer.collapsed).toEqual(saved.collapsed);
    expect(intents.filter((intent) => intent.type === "setViewState")).toEqual([]);
    peer.toggleGroup("done");
    peer.updateViewState({ ...saved, collapsed: peer.collapsed });
    const local = peer.viewState!;
    peer.receive({ type: "viewState", state: local });
    expect(peer.viewStateApplyVersion).toBe(applyVersion);
    expect(peer.authoritativeViewState).toBe(saved);
    expect(peer.collapsed.done).toBe(false);
    peer.receive({
      type: "viewState",
      state: { ...saved, revision: local.revision + 1, editor: null },
    });
    expect(peer.viewStateApplyVersion).toBe(applyVersion + 1);
    expect(peer.quick).toBeNull();
    expect(peer.collapsed.done).toBe(true);
  });
  it("keeps revisions monotonic when a deferred editor retires before the first edit elsewhere", async () => {
    const main = new MonitorStore("generation");
    const first = testRow();
    const other = { ...testEnvironment, environmentId: EnvironmentId.make("other") };
    const second = testRow({ environmentId: other.environmentId });
    main.register(first.environmentId);
    main.register(second.environmentId);
    main.setCohort([testEnvironment, other], [first, second], { ...emptyCounts(), waiting: 2 });
    const editor = (row: ThreadMonitorRow) => ({
      ref: refOf(row),
      quick: true,
      focused: true,
      selectionStart: 0,
      selectionEnd: 0,
    });
    expect(main.editViewState({ ...main.viewState, revision: 7, editor: editor(first) })).toBe(
      true,
    );
    main.setCohort([other], [second], { ...emptyCounts(), waiting: 1 });

    const { peer, intents } = setup();
    snapshot(peer, [second], other);
    peer.receive({ type: "viewState", state: main.viewState });
    expect(peer.viewState).toBeNull();
    await main.retire(first.environmentId);
    const retired = {
      ...testEnvironment,
      type: "invalidateEnvironment" as const,
      requestId: "removed",
    };
    peer.receive(retired);
    peer.receive(retired);
    expect(main.viewState.revision).toBe(8);
    peer.updateViewState({ ...emptyMonitorViewState("generation"), editor: editor(second) });
    const intent = intents.find((item) => item.type === "setViewState");
    expect(intent?.state.revision).toBe(9);
    expect(main.editViewState(intent!.state)).toBe(true);

    const replacement = setup().peer;
    snapshot(replacement, [second], other);
    replacement.receive({ type: "viewState", state: main.viewState });
    expect(replacement.quick).toBe(monitorThreadKey(second));
    replacement.receive({ type: "reset", publisherGeneration: "next" });
    replacement.receive({ type: "viewState", state: emptyMonitorViewState("next") });
    expect(replacement.viewState?.revision).toBe(0);
  });

  it.each(["retired", "different epoch", "reset"])(
    "does not replay an editor into a replacement machine (%s)",
    (scenario) => {
      const { peer, intents } = setup();
      const row = testRow();
      for (const frame of monitorSnapshot({
        publisherGeneration: "generation",
        revision: 1,
        environments: [],
        rows: [],
        counts: emptyCounts(),
      }))
        peer.receive(frame);
      peer.receive({
        type: "viewState",
        state: {
          ...emptyMonitorViewState("generation"),
          revision: 1,
          editor: {
            ref: refOf(row),
            quick: true,
            focused: true,
            selectionStart: 1,
            selectionEnd: 1,
          },
        },
      });
      if (scenario === "retired")
        peer.receive({ ...testEnvironment, type: "invalidateEnvironment", requestId: "retire" });
      if (scenario === "reset") {
        peer.receive({ type: "reset", publisherGeneration: "next" });
        peer.receive({ type: "reset", publisherGeneration: "generation" });
      }
      intents.length = 0;
      const env =
        scenario === "reset" ? testEnvironment : { ...testEnvironment, environmentEpoch: 1 };
      snapshot(peer, [{ ...row, environmentEpoch: env.environmentEpoch }], env);
      expect(peer.quick).toBeNull();
      expect(peer.viewState?.editor ?? null).toBeNull();
      expect(
        intents.filter(
          (intent) => intent.type === "requestSnapshot" && !intent.restoreIdentityReplay,
        ),
      ).toEqual([]);
    },
  );

  it("commits complete snapshots only, retains complete counts and refuses old epoch data", () => {
    const { peer, intents } = setup();
    const rows = Array.from({ length: 140 }, (_, index) =>
      testRow({ threadId: ThreadId.make(`thread-${index}`) }),
    );
    const frames = monitorSnapshot({
      publisherGeneration: "generation",
      revision: 1,
      environments: [testEnvironment],
      rows,
      counts: { ...emptyCounts(), waiting: 900 },
    });
    expect(frames).toHaveLength(3);
    peer.receive(frames[0]!);
    expect(peer.rows.size).toBe(0);
    peer.receive(frames[1]!);
    expect(peer.rows.size).toBe(0);
    peer.receive(frames[2]!);
    expect(peer.rows.size).toBe(140);
    expect(peer.counts.waiting).toBe(900);
    peer.receive({ ...testEnvironment, type: "invalidateEnvironment", requestId: "retire" });
    expect(peer.rows.size).toBe(0);
    snapshot(peer, rows, testEnvironment, frames[0]!.counts);
    expect(peer.rows.size).toBe(0);
    expect(intents).toContainEqual({ type: "requestSnapshot" });
  });
  it("purges both mirrors, selected text and late acknowledgments while preserving a surviving route", () => {
    const { peer } = setup();
    const row = testRow();
    snapshot(peer, [row]);
    peer.edit({ ...peer.draft(row), revision: 1, text: "reply" });
    peer.edit({
      ...peer.draft(row, RuntimeRequestId.make("question")),
      revision: 1,
      answers: { q: "choice" },
    });
    peer.select(row);
    peer.receive({
      type: "detail",
      detail: {
        ...refOf(row),
        selectionId: peer.selection!.selectionId,
        revision: 1,
        entries: [{ id: "text", role: "assistant", text: "private text", excerpt: false }],
        request: null,
        plan: null,
        unavailableReason: null,
      },
    });
    snapshot(peer, [row], { ...testEnvironment, transport: "disconnected", freshness: "cached" });
    expect(peer.drafts.size).toBe(2);
    expect(peer.detail?.entries[0]?.text).toBe("private text");
    peer.receive({ ...refOf(row), type: "invalidateEnvironment", requestId: "retire" });
    expect(peer.drafts.size).toBe(0);
    expect(peer.selection).toBeNull();
    expect(peer.detail).toBeNull();
    peer.receive({
      type: "draft",
      draft: {
        ...refOf(row),
        revision: 20,
        kind: "reply",
        requestId: null,
        text: "late private text",
        answers: {},
      },
    });
    peer.receive({
      ...refOf(row),
      type: "actionResult",
      actionId: "late",
      commandId: CommandId.make("late"),
      status: "accepted",
      reason: null,
    });
    expect(peer.drafts.size).toBe(0);
    expect(peer.results.size).toBe(0);
    snapshot(peer, [{ ...row, environmentEpoch: 1 }], { ...testEnvironment, environmentEpoch: 1 });
    expect(peer.rows.has(monitorThreadKey(row))).toBe(true);
    expect(peer.drafts.has(monitorDraftKey(row))).toBe(false);
  });
  it.each(["unknown", "accepted"] as const)(
    "keeps a quick reply's %s result across a missing list membership",
    (status) => {
      const { peer } = setup();
      const row = testRow();
      snapshot(peer, [row]);
      peer.setQuick(monitorThreadKey(row));
      const action = {
        ...refOf(row),
        type: "send" as const,
        actionId: "quick",
        commandId: CommandId.make("command"),
        messageId: MessageId.make("message"),
        draftRevision: 1,
        text: "reply",
      };
      peer.edit({ ...peer.draft(row), revision: 1, text: action.text });
      peer.action(action);
      snapshot(peer, [], { ...testEnvironment, environmentId: EnvironmentId.make("other") });
      // The broker's timeout or late acknowledgment can precede the reveal snapshot.
      const result = { ...acceptedDraft(action), status };
      peer.receive({ ...result, commandId: CommandId.make("wrong-command") });
      peer.receive({ ...result, environmentEpoch: 1 });
      peer.receive({ ...result, threadId: ThreadId.make("other-thread") });
      peer.receive({ ...result, actionId: "unrelated" });
      expect(peer.results.size).toBe(1);
      expect(peer.results.get(action.actionId)?.status).toBe("pending");
      peer.receive(result);
      peer.receive({ ...result, status: "pending" });
      expect(peer.getSnapshot().results.get(action.actionId)?.status).not.toBe(status);
      snapshot(peer, [row]);
      expect(peer.getSnapshot().results.get(action.actionId)).toEqual(result);
      expect(peer.actions.get(action.actionId)?.messageId).toBe(action.messageId);
      expect(peer.draft(row).text).toBe(status === "accepted" ? "" : action.text);
      peer.receive({ ...testEnvironment, type: "invalidateEnvironment", requestId: "retire" });
      peer.receive(result);
      expect(peer.results.size).toBe(0);
    },
  );
  it.each(["submitted", "edited"])(
    "applies a delayed draft clear to a recreated peer with a %s reply only at its submitted revision",
    (scenario) => {
      const row = testRow();
      const main = new MonitorStore("generation");
      main.register(row.environmentId);
      main.setCohort([testEnvironment], [row], { ...emptyCounts(), waiting: 1 });
      const action = {
        ...refOf(row),
        type: "send" as const,
        actionId: "replayed",
        commandId: CommandId.make("replayed-command"),
        messageId: MessageId.make("sent-message"),
        draftRevision: 1,
        text: "already sent",
      };
      const submitted = { ...main.draft(row), revision: 1, text: action.text };
      main.edit(submitted);
      main.recordIdentity(action);
      main.result({ ...acceptedDraft(action), status: "pending" });
      const { peer } = setup();
      snapshot(peer, [row]);
      peer.receive({ type: "draft", draft: submitted });
      for (const result of main.replayResults()) peer.receive(result);
      expect(peer.actions.has(action.actionId)).toBe(false);
      peer.receive({
        type: "viewState",
        state: {
          ...emptyMonitorViewState("generation"),
          editor: {
            ref: refOf(row),
            quick: true,
            focused: true,
            selectionStart: 0,
            selectionEnd: 0,
          },
        },
      });
      if (scenario === "edited") peer.edit({ ...submitted, revision: 2, text: "new text" });
      snapshot(peer, [], { ...testEnvironment, environmentId: EnvironmentId.make("other") });
      const accepted = acceptedDraft(action);
      const cleared = main.result(accepted)!;
      expect(cleared.text).toBe("");
      peer.receive(accepted);
      peer.receive({ type: "draft", draft: { ...cleared, environmentEpoch: 7, revision: 9 } });
      peer.receive({ type: "draft", draft: cleared });
      peer.receive({ type: "draft", draft: submitted });
      snapshot(peer, [row]);
      expect(peer.quick).toBe(monitorThreadKey(row));
      expect(peer.drafts.size).toBe(1);
      expect(peer.draft(row).text).toBe(scenario === "edited" ? "new text" : "");
      expect(peer.getSnapshot().results.get(action.actionId)?.status).toBe("accepted");
    },
  );
  it("syncs list edits from a recreated peer before its deferred editor returns", () => {
    const { peer, intents } = setup();
    const row = testRow();
    const other = { ...testEnvironment, environmentId: EnvironmentId.make("other") };
    const second = testRow({ environmentId: other.environmentId });
    const main = new MonitorStore("generation");
    main.register(row.environmentId);
    main.register(other.environmentId);
    main.setCohort([testEnvironment, other], [row, second], { ...emptyCounts(), waiting: 2 });
    const editor = {
      ref: refOf(row),
      quick: true,
      focused: true,
      selectionStart: 1,
      selectionEnd: 2,
    };
    expect(main.editViewState({ ...main.viewState, revision: 3, editor })).toBe(true);
    main.setCohort([other], [second], { ...emptyCounts(), waiting: 1 });
    snapshot(peer, [second], other);
    peer.receive({ type: "viewState", state: main.viewState });
    peer.toggleGroup("waiting");
    peer.updateViewState({
      ...emptyMonitorViewState("generation"),
      collapsed: peer.collapsed,
      list: { scrollTop: 30, anchors: [] },
    });
    const edit = intents.find((intent) => intent.type === "setViewState");
    expect(edit?.state.editor).toEqual(editor);
    expect(main.editViewState(edit!.state)).toBe(true);
    peer.receive({ type: "viewState", state: main.viewState });
    expect(peer.quick).toBeNull();
    expect(peer.authoritativeViewState?.editor).toBeNull();
    snapshot(peer, [row]);
    peer.receive({ type: "viewState", state: main.viewState });
    expect(peer.quick).toBe(monitorThreadKey(row));
    expect(peer.collapsed.waiting).toBe(true);
    expect(peer.viewState?.list.scrollTop).toBe(30);
  });
  it("merges only intentional toggles into the first replay without overwriting the editor", () => {
    const { peer, intents } = setup();
    const row = testRow();
    snapshot(peer, [row]);
    const initial = emptyMonitorViewState("generation");
    peer.toggleGroup("working");
    peer.updateViewState({ ...initial, collapsed: peer.collapsed });
    expect(intents.some((intent) => intent.type === "setViewState")).toBe(false);
    const saved = {
      ...initial,
      collapsed: { ...initial.collapsed, done: true },
      list: { scrollTop: 45, anchors: [] },
      editor: { ref: refOf(row), quick: true, focused: true, selectionStart: 0, selectionEnd: 0 },
    };
    peer.receive({ type: "viewState", state: saved });
    const merged = { ...saved, revision: 1, collapsed: { ...saved.collapsed, working: true } };
    expect(peer.collapsed).toEqual(merged.collapsed);
    expect(peer.authoritativeViewState).toEqual(merged);
    expect(peer.quick).toBe(monitorThreadKey(row));
    peer.receive({ type: "viewState", state: merged });
    expect(intents.filter((intent) => intent.type === "setViewState")).toEqual([
      { type: "setViewState", state: merged },
    ]);
  });

  it.each([1, 7])(
    "keeps startup toggles through an optimistic editor capture before saved revision %i",
    (revision) => {
      const { peer, intents } = setup();
      const row = testRow();
      snapshot(peer, [row]);
      const initial = emptyMonitorViewState("generation");
      peer.toggleGroup("working");
      peer.setQuick(monitorThreadKey(row));
      peer.updateViewState({
        ...initial,
        collapsed: peer.collapsed,
        editor: { ref: refOf(row), quick: true, focused: true, selectionStart: 0, selectionEnd: 0 },
      });
      // This first local revision would be rejected against the publisher's saved state.
      const local = peer.viewState!;
      expect(local.revision).toBe(1);
      const saved = { ...initial, revision, collapsed: { ...initial.collapsed, done: true } };
      peer.receive({ type: "viewState", state: saved });
      const merged = {
        ...(revision === local.revision ? local : saved),
        revision: revision + 1,
        collapsed: { ...saved.collapsed, working: true },
      };
      expect(peer.collapsed).toEqual(merged.collapsed);
      expect(peer.viewState).toEqual(merged);
      peer.receive({ type: "viewState", state: merged });
      expect(intents.filter((intent) => intent.type === "setViewState")).toHaveLength(2);
      peer.receive({ type: "viewState", state: { ...initial, revision: revision + 2 } });
      expect(peer.collapsed).toEqual(initial.collapsed);
    },
  );

  it("waits for the matching detail when a list edit echoes before the restoration replay", () => {
    const { peer, intents } = setup();
    const row = testRow();
    snapshot(peer, [], { ...testEnvironment, environmentId: EnvironmentId.make("other") });
    const initial = emptyMonitorViewState("generation");
    const saved = {
      ...initial,
      revision: 3,
      editor: { ref: refOf(row), quick: false, focused: true, selectionStart: 1, selectionEnd: 2 },
    };
    peer.receive({ type: "viewState", state: saved });
    peer.toggleGroup("working");
    peer.updateViewState({ ...initial, collapsed: peer.collapsed });
    const edit = intents.find((intent) => intent.type === "setViewState")!;
    snapshot(peer, [row]);
    peer.receive({ type: "viewState", state: edit.state });
    expect(peer.selection).toBeNull();
    const detail = {
      ...refOf(row),
      selectionId: "restored-selection",
      revision: 1,
      entries: [],
      request: null,
      plan: null,
      unavailableReason: null,
    };
    peer.receive({ type: "detail", detail });
    peer.receive({ type: "viewState", state: edit.state });
    expect(peer.selection?.selectionId).toBe(detail.selectionId);
    expect(peer.detail).toEqual(detail);
    expect(peer.collapsed.working).toBe(true);
    expect(peer.viewState).toEqual(edit.state);
  });

  it("keeps list edits between a machine's return and the deferred editor replay", () => {
    const { peer, intents } = setup();
    const row = testRow();
    const other = { ...testEnvironment, environmentId: EnvironmentId.make("other") };
    const second = testRow({ environmentId: other.environmentId });
    snapshot(peer, [second], other);
    const saved = {
      ...emptyMonitorViewState("generation"),
      revision: 3,
      editor: { ref: refOf(row), quick: true, focused: true, selectionStart: 1, selectionEnd: 2 },
    };
    peer.receive({ type: "viewState", state: saved });
    intents.length = 0;
    const showBoth = () => {
      for (const frame of monitorSnapshot({
        publisherGeneration: "generation",
        revision: peer.viewRevision + 1,
        environments: [testEnvironment, other],
        rows: [row, second],
        counts: { ...emptyCounts(), waiting: 2 },
      }))
        peer.receive(frame);
    };
    showBoth();
    peer.toggleGroup("working");
    peer.updateViewState({
      ...emptyMonitorViewState("generation"),
      collapsed: peer.collapsed,
      list: { scrollTop: 48, anchors: [] },
    });
    // The delayed snapshot precedes the acknowledgment of the newer list edit.
    showBoth();
    peer.receive({ type: "viewState", state: saved });
    expect(peer.collapsed.working).toBe(true);
    expect(peer.quick).toBeNull();
    expect(intents.filter((intent) => intent.type === "requestSnapshot")).toHaveLength(1);
    const edit = intents.find((intent) => intent.type === "setViewState");
    expect(edit?.state).toMatchObject({
      revision: 4,
      editor: saved.editor,
      list: { scrollTop: 48 },
    });
    peer.receive({ type: "viewState", state: edit!.state });
    expect(peer.quick).toBe(monitorThreadKey(row));
    expect(peer.collapsed.working).toBe(true);
    expect(peer.viewState?.list.scrollTop).toBe(48);
  });

  it("preserves list changes while a quick editor is suspended and after its retirement", () => {
    const { peer, intents } = setup();
    const row = testRow();
    snapshot(peer, [row]);
    const saved = {
      ...emptyMonitorViewState("generation"),
      revision: 1,
      editor: { ref: refOf(row), quick: true, focused: true, selectionStart: 1, selectionEnd: 2 },
    };
    peer.receive({ type: "viewState", state: saved });
    const other = { ...testEnvironment, environmentId: EnvironmentId.make("other") };
    snapshot(peer, [testRow({ environmentId: other.environmentId })], other);
    peer.toggleGroup("waiting");
    peer.updateViewState({
      ...emptyMonitorViewState("generation"),
      collapsed: peer.collapsed,
      list: { scrollTop: 27, anchors: [] },
    });
    expect(intents.find((intent) => intent.type === "setViewState")?.state).toMatchObject({
      editor: saved.editor,
      collapsed: { waiting: true },
      list: { scrollTop: 27 },
    });
    peer.receive({ ...testEnvironment, type: "invalidateEnvironment", requestId: "retire" });
    expect(peer.collapsed.waiting).toBe(true);
    expect(peer.viewState?.list.scrollTop).toBe(27);
    expect(peer.viewState?.editor).toBeNull();
  });
  it("keeps newer typing when an older send is accepted and rejects identity-mismatched results", () => {
    const { peer } = setup();
    const row = testRow();
    snapshot(peer, [row]);
    const commandId = CommandId.make("command");
    const action = {
      ...refOf(row),
      type: "send" as const,
      actionId: "send",
      commandId,
      messageId: MessageId.make("message"),
      draftRevision: 2,
      text: "sent",
    };
    peer.action(action);
    expect(peer.results.get("send")?.status).toBe("pending");
    expect(peer.actions.get("send")).not.toHaveProperty("text");
    peer.edit({ ...peer.draft(row), revision: 3, text: "newer typing" });
    const accepted = acceptedDraft(action);
    peer.receive({ ...accepted, actionId: "unrecognized", submittedDraftRevision: 3 });
    expect(peer.draft(row).text).toBe("newer typing");
    peer.receive({
      ...accepted,
      commandId: CommandId.make("wrong-command"),
      submittedDraftRevision: 3,
    });
    expect(peer.results.get("send")?.status).toBe("pending");
    expect(peer.draft(row).text).toBe("newer typing");
    peer.receive(accepted);
    expect(peer.results.get("send")?.status).toBe("accepted");
    expect(peer.draft(row).text).toBe("newer typing");
  });
  it("clears the acknowledged answer in both stores without changing the reply", () => {
    const { peer } = setup();
    const row = testRow();
    snapshot(peer, [row]);
    const main = new MonitorStore("generation");
    main.register(row.environmentId);
    main.setCohort([testEnvironment], [row], { ...emptyCounts(), waiting: 1 });
    const requestId = RuntimeRequestId.make("question");
    const action = {
      ...refOf(row),
      type: "respondToUserInput" as const,
      actionId: "answer",
      commandId: CommandId.make("command"),
      requestId,
      answers: { q: "answer" },
      draftRevision: 1,
    };
    const reply = { ...peer.draft(row), revision: 1, text: "unsent" };
    const decision = { ...peer.draft(row, requestId), revision: 1, answers: action.answers };
    for (const store of [main, peer]) {
      store.edit(reply);
      store.edit(decision);
    }
    main.recordIdentity(action);
    peer.action(action);
    expect(peer.actions.get("answer")).toEqual(main.identities.get("answer"));
    expect(peer.actions.get("answer")).not.toHaveProperty("answers");
    const result = acceptedDraft(action);
    main.result(result);
    peer.receive(result);
    for (const store of [main, peer]) {
      expect(store.draft(row)).toBe(reply);
      expect(store.draft(row, requestId)).toEqual({ ...decision, revision: 2, answers: {} });
    }
  });
});
