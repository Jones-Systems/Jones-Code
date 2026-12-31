/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { buildThreadListItems } from "@t3tools/client-runtime/state/thread-list";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import type * as Atom from "effect/reactivity/Atom";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { buildThreadListRowItems } from "../../features/threads/threadList";
import { createPendingThreadOrder } from "../../features/threads/threadOrder";
import { makeRawThreadShell, makeThreadShellFixture } from "../../test-fixtures";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  beginPendingThreadOrder,
  getPendingThreadOrder,
  pendingThreadOrderAtom,
} from "../../state/thread-order";
import { steadyNavigationThreadShellsAtom } from "../../state/threads";

vi.mock("../../state/atom-registry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    steadyNavigationThreadShellsAtom: Atom.make([]).pipe(Atom.keepAlive),
  };
});
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentServerConfigsAtom: Atom.make(new Map()).pipe(Atom.keepAlive) };
});
vi.mock("../../state/use-thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  return { queuedThreadKeysAtom: Atom.make(new Set<string>()).pipe(Atom.keepAlive) };
});

const shellsAtom = steadyNavigationThreadShellsAtom as Atom.Writable<
  readonly EnvironmentThreadShell[],
  readonly EnvironmentThreadShell[]
>;
afterEach(() => appAtomRegistry.reset());

describe("delegated request changes during a mobile move", () => {
  it.each(["revealed", "re-hidden"] as const)(
    "invalidates the pending move when a delegate is %s",
    (change) => {
      const environmentId = EnvironmentId.make("destination");
      const rows = ["a", "b"].map((id) =>
        makeThreadShellFixture({ id: ThreadId.make(id), environmentId }),
      );
      const delegate = makeThreadShellFixture({
        id: ThreadId.make("delegate"),
        environmentId,
        hasPendingUserInput: true,
        delegatedFrom: {
          environmentId: EnvironmentId.make("origin"),
          threadId: ThreadId.make("parent"),
          title: "Parent",
        },
      });
      const before = change === "revealed" ? rows : [...rows, delegate];
      const after = change === "revealed" ? [...rows, delegate] : rows;
      appAtomRegistry.set(shellsAtom, before);
      const move = beginPendingThreadOrder(
        createPendingThreadOrder({
          section: "active",
          ordered: before,
          movedId: `${environmentId}:b`,
          direction: "up",
          assignments: [
            { id: `${environmentId}:b`, orderKey: "aa" },
            { id: `${environmentId}:a`, orderKey: "bb" },
          ],
        }),
      );
      expect(move.isPending()).toBe(true);
      appAtomRegistry.set(shellsAtom, after);
      expect(move.isPending()).toBe(false);
      expect(appAtomRegistry.get(pendingThreadOrderAtom)).toBeNull();
      move.complete();
      appAtomRegistry.set(shellsAtom, before);
      expect(getPendingThreadOrder()).toBeNull();
    },
  );
});

const now = "2026-10-27T12:00:00.000Z";
const destination = EnvironmentId.make("destination");

function delegate(kind: "command" | "user_input", settledOverride: "settled" | null) {
  return presentThreadShell(
    destination,
    makeRawThreadShell({
      id: ThreadId.make("revealed-delegate"),
      delegatedFrom: {
        environmentId: EnvironmentId.make("origin"),
        threadId: ThreadId.make("parent"),
        title: "Parent",
      },
      status: "waiting",
      activityRunStatus: "waiting",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("request"),
        kind,
        createdAt: DateTime.makeUnsafe(now),
      },
      settledOverride,
      settledAt: settledOverride === null ? null : DateTime.makeUnsafe(now),
    }),
  );
}

describe("mobile list placement of revealed delegates", () => {
  it.each(["command", "user_input"] as const)(
    "lists an actionable %s in the active block",
    (kind) => {
      const thread = delegate(kind, null);
      const layout = buildThreadListItems({
        threads: [thread],
        environmentId: null,
        searchQuery: "",
        now,
        workingShelfEnabled: true,
      });
      expect(layout.items.map((item) => [item.thread.id, item.variant, item.snoozed])).toEqual([
        [thread.id, "card", false],
      ]);
      expect(layout.workingCount).toBe(0);
      expect(layout.settledCount).toBe(0);
      expect(
        buildThreadListRowItems({ ...layout, pendingTasks: [] }).map((item) => item.type),
      ).toEqual(["list-thread"]);
    },
  );

  it("keeps an asking settled delegate in the settled shelf", () => {
    const thread = delegate("user_input", "settled");
    const layout = buildThreadListItems({
      threads: [thread],
      environmentId: null,
      searchQuery: "",
      now,
      workingShelfEnabled: true,
    });
    expect(layout.items.map((item) => [item.thread.id, item.variant])).toEqual([
      [thread.id, "slim"],
    ]);
    expect(layout.settledCount).toBe(1);
    expect(layout.settledShelfHeaderIndex).toBe(0);
    expect(
      buildThreadListRowItems({ ...layout, pendingTasks: [] }).map((item) => item.type),
    ).toEqual(["list-settled-shelf", "list-thread"]);
  });
});
