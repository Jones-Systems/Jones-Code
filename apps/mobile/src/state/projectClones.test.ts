/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("./atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("./server", () => ({ serverEnvironment: {} }));
vi.mock("./sourceControl", () => ({ sourceControlEnvironment: {} }));

import { waitForFreshCloneSettlement } from "./projectClones";

const projectId = ProjectId.make("handoff");
const clone = (phase: ProjectCloneSnapshot["phase"]): ProjectCloneSnapshot => ({
  projectId,
  remoteUrl: "https://github.com/acme/app.git",
  destinationPath: "/work/app",
  repository: null,
  phase,
  stage: "receiving",
  percent: null,
  detail: null,
  error: phase === "failed" ? "authentication failed" : null,
  startedAt: "2026-12-08T00:00:00.000Z",
  endedAt: phase === "running" ? null : "2026-12-08T00:01:00.000Z",
  sequence: 1,
});

/**
 * Like the real `projectClones` subscription, each subscription is an open stream: it sends
 * snapshots as they are offered and never completes, so every value stays `waiting`.
 */
function openCloneFeed() {
  const subscriptions: Array<Queue.Queue<ReadonlyArray<ProjectCloneSnapshot>>> = [];
  const closed = { count: 0 };
  const atom = Atom.make(
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<ReadonlyArray<ProjectCloneSnapshot>>();
        subscriptions.push(queue);
        return Stream.fromQueue(queue).pipe(Stream.ensuring(Effect.sync(() => closed.count++)));
      }),
    ),
  );
  const registry = AtomRegistry.make();
  cleanups.push(() => registry.dispose());
  return {
    atom,
    registry,
    subscriptions,
    closed,
    /** Sends a snapshot on the latest subscription. */
    send: (snapshot: ReadonlyArray<ProjectCloneSnapshot>) =>
      Queue.offerUnsafe(subscriptions.at(-1)!, snapshot),
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

it("waits through running on a fresh snapshot and settles on done", async () => {
  const feed = openCloneFeed();
  const release = feed.registry.mount(feed.atom);
  cleanups.push(release);
  await vi.waitFor(() => expect(feed.subscriptions).toHaveLength(1));
  // A snapshot from before the clone was registered.
  feed.send([]);
  await vi.waitFor(() => expect(feed.registry.get(feed.atom)._tag).toBe("Success"));
  expect(feed.registry.get(feed.atom).waiting).toBe(true);

  let settled: ProjectCloneSnapshot | null | undefined;
  const waiting = waitForFreshCloneSettlement(feed.registry, feed.atom, projectId).then(
    (value) => (settled = value),
  );
  await vi.waitFor(() => expect(feed.subscriptions).toHaveLength(2));
  feed.send([clone("running")]);
  await vi.waitFor(() =>
    expect(feed.registry.get(feed.atom)).toMatchObject({ value: [clone("running")] }),
  );
  expect(settled).toBeUndefined();
  feed.send([clone("done")]);
  await waiting;
  expect(settled).toEqual(clone("done"));
});

it("settles on a failed clone and on a fresh snapshot without the clone", async () => {
  const feed = openCloneFeed();
  cleanups.push(feed.registry.mount(feed.atom));
  await vi.waitFor(() => expect(feed.subscriptions).toHaveLength(1));
  feed.send([clone("running")]);

  const failed = waitForFreshCloneSettlement(feed.registry, feed.atom, projectId);
  await vi.waitFor(() => expect(feed.subscriptions).toHaveLength(2));
  feed.send([clone("failed")]);
  await expect(failed).resolves.toEqual(clone("failed"));

  const absent = waitForFreshCloneSettlement(feed.registry, feed.atom, projectId);
  await vi.waitFor(() => expect(feed.subscriptions).toHaveLength(3));
  feed.send([]);
  await expect(absent).resolves.toBeNull();
});

it("stops waiting and unsubscribes when aborted", async () => {
  const feed = openCloneFeed();
  const abort = new AbortController();
  const waiting = waitForFreshCloneSettlement(feed.registry, feed.atom, projectId, abort.signal);
  await vi.waitFor(() => expect(feed.subscriptions.length).toBeGreaterThan(0));
  feed.send([clone("running")]);
  abort.abort();
  await expect(waiting).resolves.toBeNull();
  // With its only reader gone, the subscription is released.
  await vi.waitFor(() => expect(feed.closed.count).toBe(feed.subscriptions.length));
  await expect(
    waitForFreshCloneSettlement(feed.registry, feed.atom, projectId, abort.signal),
  ).resolves.toBeNull();
});
