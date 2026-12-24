import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { createChildThreadApprovalsAtom } from "@t3tools/client-runtime/state/thread-requests";
import {
  createEnvironmentThreadDetailAtoms,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { resolveBackgroundThreadRequest } from "../../components/backgroundThreadAnnouncement";
import { createRunningThreadKeepAliveAtom } from "../../state/threads";
import { makeThreadFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import {
  browserPageSaveConnection,
  isMeteredBrowserConnection,
} from "../idlePageSaves/meteredConnection";

const local = EnvironmentId.make("local");
const wsl = EnvironmentId.make("wsl");
const running = (id: string) => ({ id: ThreadId.make(id), status: "running" as const });

function setup() {
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  onTestFinished(() => registry.dispose());
  const environments = Atom.make<ReadonlyArray<EnvironmentId>>([local, wsl]);
  const shells = Atom.family((_environment: EnvironmentId) =>
    Atom.make<ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "status">>>([]),
  );
  const keys = new Set<string>();
  const states = Atom.family((_key: string) =>
    Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
    ).pipe(Atom.setIdleTTL(0)),
  );
  const stateAtom = (environment: EnvironmentId, id: ThreadId) => {
    const key = `${environment}:${id}`;
    keys.add(key);
    return states(key);
  };
  const keepAlive = createRunningThreadKeepAliveAtom({
    environmentIdsAtom: environments,
    threadsAtom: shells,
    stateAtom,
  });
  const release = registry.mount(keepAlive);
  const open = () => {
    for (let task = tasks.shift(); task !== undefined; task = tasks.shift()) task();
    return [...keys].filter((key) => registry.getNodes().has(states(key))).toSorted();
  };
  return { registry, environments, shells, stateAtom, keepAlive, release, open };
}

it("keeps all 60 local streams mounted across shell edits and reordering", () => {
  const h = setup();
  const rows = Array.from({ length: 59 }, (_, index) => running(String(index)));
  const primary = rows.map((row) => `local:${row.id}`).toSorted();
  h.registry.set(h.shells(wsl), [running("0")]);
  expect(h.open()).toEqual(["wsl:0"]);
  h.registry.set(h.shells(local), rows);
  expect(h.open()).toEqual([...primary, "wsl:0"]);
  const kept = h.registry.get(h.keepAlive);

  const foreground = h.stateAtom(local, ThreadId.make("8"));
  const closeView = h.registry.mount(foreground);
  h.registry.set(h.shells(local), [
    { id: ThreadId.make("idle"), status: "idle" },
    ...rows.map((row) => ({ ...row, status: "starting" as const })),
  ]);
  expect(h.registry.get(h.keepAlive)).toBe(kept);
  h.registry.set(h.shells(local), rows.toReversed());
  expect(h.registry.get(h.keepAlive)).toBe(kept);
  expect(h.open()).toEqual([...primary, "wsl:0"]);

  h.registry.set(h.environments, [local]);
  expect(h.open()).toEqual(primary);
  h.release();
  expect(h.open()).toEqual(["local:8"]);
  closeView();
  expect(h.open()).toEqual([]);
});

it("mounts a previously visited thread when another client starts it after three others", () => {
  const h = setup();
  const projection = makeThreadProjectionFixture();
  const id = projection.thread.id;
  const detail = h.stateAtom(local, id);
  const idle = AsyncResult.success<EnvironmentThreadState>({
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    status: "live",
    data: Option.some(projection),
  });
  const closeView = h.registry.mount(detail);
  h.registry.set(detail, idle);
  closeView();
  expect(h.open()).toEqual([]);

  const others = ["a", "b", "c"].map(running);
  h.registry.set(h.shells(local), others);
  expect(h.open()).toEqual(["local:a", "local:b", "local:c"]);
  h.registry.set(h.shells(local), [...others, { id, status: "preparing" }]);
  expect(h.open()).toEqual(["local:a", "local:b", "local:c", `local:${id}`]);

  // The resumed stream can emit its retained idle detail before the first replay event.
  h.registry.set(detail, idle);
  h.registry.set(h.shells(local), [
    ...others,
    running(id),
    { id: ThreadId.make("e"), status: "queued" },
  ]);
  expect(h.open()).toEqual(["local:a", "local:b", "local:c", "local:e", `local:${id}`]);
});

it("admits a replacement while the stopped detail is still synchronizing", () => {
  const h = setup();
  const projection = makeThreadProjectionFixture();
  const stopping = projection.thread.id;
  const detail = h.stateAtom(local, stopping);
  const others = ["b", "c"].map(running);
  h.registry.set(h.shells(local), [running(stopping), ...others]);
  expect(h.open()).toEqual(["local:b", "local:c", `local:${stopping}`]);
  h.registry.set(h.shells(local), [...others, running("d")]);
  const settled = { ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) };
  h.registry.set(
    detail,
    AsyncResult.success<EnvironmentThreadState>({ ...settled, status: "synchronizing" }),
  );
  expect(h.open()).toEqual(["local:b", "local:c", "local:d", `local:${stopping}`]);
  h.registry.set(
    detail,
    AsyncResult.success<EnvironmentThreadState>({ ...settled, status: "live" }),
  );
  expect(h.open()).toEqual(["local:b", "local:c", "local:d"]);
});

it("allows a shell approval to mount its own detail independently of running threads", () => {
  const h = setup();
  const source = makeThreadFixture().source;
  const waiting: OrchestrationV2ThreadShell = {
    ...source,
    status: "waiting",
    pendingRuntimeRequest: {
      kind: "command",
      id: RuntimeRequestId.make("request"),
      createdAt: source.updatedAt,
    },
  };
  h.registry.set(h.shells(local), [running("a"), running("b"), running("c"), waiting]);
  expect(h.open()).toEqual(["local:a", "local:b", "local:c"]);
  const child = presentThreadShell(local, waiting);
  expect(resolveBackgroundThreadRequest(child)).toEqual({
    request: "approval",
    requestId: "request",
  });
  const children = Atom.make([child]);
  const approvals = createChildThreadApprovalsAtom({
    childThreadInputsAtom: () => children,
    pendingRequestsAtom: createEnvironmentThreadDetailAtoms(h.stateAtom).pendingRequestsAtom,
  });
  const close = h.registry.mount(approvals({ environmentId: local, threadId: ThreadId.make("p") }));
  expect(h.open()).toEqual(["local:a", "local:b", "local:c", `local:${waiting.id}`]);
  close();
  expect(h.open()).toEqual(["local:a", "local:b", "local:c"]);
});

it.each([
  [{ saveData: true, type: "wifi" }, true],
  [{ saveData: false, type: "cellular" }, true],
  [{ saveData: false, type: "wifi" }, false],
  [{}, false],
])("%o is metered: %s", (connection, expected) => {
  expect(isMeteredBrowserConnection(connection)).toBe(expected);
});

it("reports a browser connection that becomes metered", async () => {
  const connection = Object.assign(new EventTarget(), { type: "wifi" });
  vi.stubGlobal("navigator", { connection });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const seen: boolean[] = [];
  const stop = browserPageSaveConnection.onChange((allowed) => seen.push(allowed));
  expect(await browserPageSaveConnection.allowsBackgroundSaves()).toBe(true);
  connection.type = "cellular";
  connection.dispatchEvent(new Event("change"));
  expect(await browserPageSaveConnection.allowsBackgroundSaves()).toBe(false);
  stop();
  connection.dispatchEvent(new Event("change"));
  expect(seen).toEqual([false]);
});
