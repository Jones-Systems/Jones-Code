import { EnvironmentId, ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  makeQueuedRunEditStore,
  makeQueuedRunsAtom,
  movedQueuedEditSelection,
  queuedEditBasedOn,
  resolveQueuedEditExit,
  type QueuedRunStatus,
} from "./queuedRunEdit.ts";

const RUN = RunId.make("run-1");
const queued = (status = "queued"): ReadonlyArray<QueuedRunStatus> => [{ id: RUN, status }];

function setup(initialRuns: ReadonlyArray<QueuedRunStatus> | null = queued()) {
  const registry = AtomRegistry.make();
  const runs = Atom.make<ReadonlyArray<QueuedRunStatus> | null>(initialRuns);
  const store = makeQueuedRunEditStore<{ readonly runId: RunId; readonly text: string }>({
    registry,
    label: "test-queued-run-edits",
  });
  const exits: Array<{ threadKey: string; text: string }> = [];
  const begin = () =>
    store.begin(
      "env:thread",
      { runId: RUN, text: "draft" },
      { runs, onRunLeftQueue: (threadKey, edit) => exits.push({ threadKey, text: edit.text }) },
    );
  return { registry, runs, store, exits, begin };
}

describe("resolveQueuedEditExit", () => {
  it("keeps a changed edit only when the thread draft is empty", () => {
    expect(resolveQueuedEditExit({ editChanged: true, threadDraftEmpty: true })).toBe("kept");
    expect(resolveQueuedEditExit({ editChanged: true, threadDraftEmpty: false })).toBe("discarded");
  });
});

const on = (account: string, model = "m") => ({
  instanceId: ProviderInstanceId.make(account),
  model,
});

describe("movedQueuedEditSelection", () => {
  const moved = { original: on("limited"), current: on("next") };

  it("moves an account nobody picked and keeps the edited model", () => {
    expect(
      movedQueuedEditSelection({ ...moved, accountPicked: false, drafted: on("limited") }),
    ).toEqual(on("next"));
    expect(
      movedQueuedEditSelection({ ...moved, accountPicked: false, drafted: on("limited", "other") }),
    ).toEqual(on("next", "other"));
  });

  it.each([true, undefined])(
    "keeps the drafted account when picked is %s, also when it equals the old one",
    (accountPicked) => {
      expect(
        movedQueuedEditSelection({ ...moved, accountPicked, drafted: on("limited") }),
      ).toBeNull();
    },
  );
});

describe("queuedEditBasedOn", () => {
  const version = (text: string, at: number) => ({
    text,
    attachments: [],
    updatedAt: DateTime.makeUnsafe(at),
  });

  const base = version("sent", 1);
  const newer = version("sent", 2);
  const shows = (account: string, message: typeof base | undefined = newer) => ({
    message,
    modelSelection: on(account),
  });

  it("counts an account move as seen, but not another person's text", () => {
    const edit = { base, modelSelection: on("next") };
    expect(queuedEditBasedOn(edit, shows("next"))).toEqual(newer.updatedAt);
    expect(queuedEditBasedOn(edit, shows("next", version("changed elsewhere", 2)))).toEqual(
      base.updatedAt,
    );
    expect(queuedEditBasedOn(edit, { message: undefined, modelSelection: undefined })).toEqual(
      base.updatedAt,
    );
    expect(queuedEditBasedOn({ modelSelection: on("next") }, shows("next"))).toBeUndefined();
  });

  it("does not rebase over a context-only change with the same text and attachments", () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
    const context = (title: string) => ({
      version: 1 as const,
      records: [threadContextRecord(ref, title)],
    });
    const edit = { base: { ...base, context: context("Original") } };
    const seen = (title: string) =>
      queuedEditBasedOn(edit, {
        message: { ...newer, context: context(title) },
        modelSelection: undefined,
      });
    expect(seen("Original")).toEqual(newer.updatedAt);
    expect(seen("Edited elsewhere")).toEqual(base.updatedAt);
  });

  it("does not count an account saved elsewhere that this edit never took over", () => {
    // Two edits are open. C is saved in the other one; this one already picked D.
    expect(queuedEditBasedOn({ base, modelSelection: on("A") }, shows("C"))).toEqual(
      base.updatedAt,
    );
    // The message followed the thread, and got its own account elsewhere.
    const follows = { base, followsThreadSelection: true, modelSelection: on("A") };
    expect(queuedEditBasedOn(follows, shows("C"))).toEqual(base.updatedAt);
    expect(
      queuedEditBasedOn(follows, {
        message: { ...newer, followsThreadSelection: true },
        modelSelection: on("C"),
      }),
    ).toEqual(newer.updatedAt);
  });
});

describe("makeQueuedRunEditStore", () => {
  it("reports the run while it waits, and never after it left", () => {
    const { registry, runs, store } = setup();
    const seen: Array<string | undefined> = [];
    store.begin(
      "env:thread",
      { runId: RUN, text: "draft" },
      {
        runs,
        onRunLeftQueue: () => {},
        onRunQueued: (_, __, run) => seen.push(run.modelSelection?.instanceId),
      },
    );
    registry.set(runs, [{ id: RUN, status: "queued", modelSelection: on("next") }]);
    registry.set(runs, [{ id: RUN, status: "running", modelSelection: on("next") }]);
    expect(seen).toEqual([undefined, "next"]);
  });

  it("fires once when the edited run leaves the queue, with the latest edit", () => {
    const { registry, runs, store, exits, begin } = setup();
    begin();
    store.update("env:thread", (edit) => ({ ...edit, text: "changed" }));
    registry.set(runs, queued());
    expect(exits).toEqual([]);
    registry.set(runs, queued("running"));
    registry.set(runs, []);
    expect(exits).toEqual([{ threadKey: "env:thread", text: "changed" }]);
  });

  it("waits while the runs are unknown and treats a vanished run as left", () => {
    const { registry, runs, exits, begin } = setup(null);
    begin();
    expect(exits).toEqual([]);
    registry.set(runs, []);
    expect(exits).toHaveLength(1);
  });

  it("stops watching when the edit ends", () => {
    const { registry, runs, store, exits, begin } = setup();
    begin();
    store.end("env:thread");
    registry.set(runs, []);
    expect(exits).toEqual([]);
    expect(store.get("env:thread")).toBeNull();
  });

  it("holds the exit during a save and replays it when the save fails", () => {
    const { registry, runs, store, exits, begin } = setup();
    begin();
    const finishSave = store.startSave("env:thread");
    registry.set(runs, []);
    expect(exits).toEqual([]);
    expect(finishSave?.(false)).toBe(false);
    expect(exits).toHaveLength(1);
  });

  it("reports the edit still open when a save fails while its run is queued", () => {
    const { store, exits, begin } = setup();
    begin();
    const finishSave = store.startSave("env:thread");
    expect(finishSave?.(false)).toBe(true);
    expect(exits).toEqual([]);
    expect(store.get("env:thread")).toEqual({ runId: RUN, text: "draft" });
  });

  it("allows one save at a time and ends the edit when it succeeds", () => {
    const { registry, store, begin } = setup();
    begin();
    const finishSave = store.startSave("env:thread");
    expect(registry.get(store.savingAtom)).toEqual({ "env:thread": true });
    expect(store.startSave("env:thread")).toBeNull();
    expect(finishSave?.(true)).toBe(true);
    expect(store.get("env:thread")).toBeNull();
    expect(registry.get(store.savingAtom)).toEqual({});
  });
});

describe("makeQueuedRunsAtom", () => {
  const thread = (overrides: { archivedAt?: string | null; deletedAt?: string | null } = {}) => ({
    id: "thread-1",
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  });

  function setupWatched() {
    const registry = AtomRegistry.make();
    const snapshot = Atom.make<{ threads: ReadonlyArray<ReturnType<typeof thread>> } | null>({
      threads: [thread()],
    });
    let detailReads = 0;
    const detailStatus = Atom.make("live");
    const detail = Atom.make<ReadonlyArray<QueuedRunStatus> | null>(queued());
    const runs = makeQueuedRunsAtom({
      threadId: "thread-1",
      snapshot,
      detailStatus,
      runs: Atom.make((get) => {
        detailReads += 1;
        return get(detail);
      }),
    });
    const store = makeQueuedRunEditStore<{ readonly runId: RunId }>({
      registry,
      label: "test-queued-run-edits",
    });
    const exits: Array<string> = [];
    store.begin("env:thread", { runId: RUN }, { runs, onRunLeftQueue: (key) => exits.push(key) });
    return {
      registry,
      snapshot,
      detailStatus,
      detail,
      store,
      exits,
      detailReads: () => detailReads,
    };
  }

  it("waits while the thread detail is unknown", () => {
    const { registry, snapshot, detail, exits } = setupWatched();
    registry.set(snapshot, null);
    registry.set(detail, null);
    expect(exits).toEqual([]);
    registry.set(detail, []);
    expect(exits).toEqual(["env:thread"]);
  });
});
