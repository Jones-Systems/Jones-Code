import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { createChildThreadApprovalsAtom } from "@t3tools/client-runtime/state/thread-requests";
import {
  createEnvironmentThreadDetailAtoms,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, onTestFinished } from "vite-plus/test";

import { resolveBackgroundThreadRequest } from "../../components/backgroundThreadAnnouncement";
import { createRunningThreadKeepAliveAtom } from "../../state/threads";
import { makeThreadFixture, makeThreadProjectionFixture } from "../../test-fixtures";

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

it("shares three stable slots across local backends without limiting a separate view", () => {
  const h = setup();
  const rows = Array.from({ length: 18 }, (_, index) => running(String(index)));
  h.registry.set(h.shells(wsl), [running("0")]);
  expect(h.open()).toEqual(["wsl:0"]);
  h.registry.set(h.shells(local), rows);
  expect(h.open()).toEqual(["local:0", "local:1", "wsl:0"]);
  const kept = h.registry.get(h.keepAlive);

  const foreground = h.stateAtom(local, ThreadId.make("8"));
  const closeView = h.registry.mount(foreground);
  h.registry.set(h.shells(local), rows.toReversed());
  h.registry.set(h.environments, [wsl, local]);
  expect(h.registry.get(h.keepAlive)).toBe(kept);
  expect(h.open()).toEqual(["local:0", "local:1", "local:8", "wsl:0"]);

  h.registry.set(h.environments, [local]);
  expect(h.open()).toEqual(["local:0", "local:1", "local:17", "local:8"]);
  h.release();
  expect(h.open()).toEqual(["local:8"]);
  closeView();
  expect(h.open()).toEqual([]);
});

it("counts a draining stop and refills its slot without another shell update", () => {
  const h = setup();
  const projection = makeThreadProjectionFixture();
  const stopping = projection.thread.id;
  const detail = h.stateAtom(local, stopping);
  const others = ["b", "c", "d", "e"].map(running);
  h.registry.set(h.shells(local), [running(stopping), ...others]);
  expect(h.open()).toEqual(["local:b", "local:c", `local:${stopping}`]);
  h.registry.set(h.shells(local), others);
  const settled = { ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) };
  h.registry.set(
    detail,
    AsyncResult.success<EnvironmentThreadState>({ ...settled, status: "synchronizing" }),
  );
  expect(h.open()).toEqual(["local:b", "local:c", `local:${stopping}`]);
  h.registry.set(
    detail,
    AsyncResult.success<EnvironmentThreadState>({ ...settled, status: "live" }),
  );
  expect(h.open()).toEqual(["local:b", "local:c", "local:d"]);
});

it("allows a shell approval to mount its own detail even when every slot is taken", () => {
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
