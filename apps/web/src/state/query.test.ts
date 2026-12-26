/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { PullRequestOperationError } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";

const { useAtomValue, refresh } = vi.hoisted(() => ({
  useAtomValue: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue,
  useAtomRefresh: () => refresh,
}));
// The hooks run outside React here, so the message resolver is the source-English one.
vi.mock("gt-react", async (original) => {
  const gt = await original<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});

import { environmentQueryDataAtom, useEnvironmentQuery, useEnvironmentSubscription } from "./query";

const atom = Atom.make(AsyncResult.initial<string, PullRequestOperationError>());

describe("environment query error metadata", () => {
  it("retains typed pause metadata and held data without changing the readable error", () => {
    const error = new PullRequestOperationError({
      operation: "detail",
      detail: "Provider reads are paused.",
      reason: "rate-limited",
      retryAt: 60_000,
    });
    const held = AsyncResult.success("held");
    useAtomValue.mockReturnValue(AsyncResult.fail(error, { previousSuccess: Option.some(held) }));
    const query = useEnvironmentQuery(atom);
    expect(query.data).toBe("held");
    expect(query.error).toBe(error.message);
    expect(query.failure).toBe(error);
    expect(query.dataUpdatedAt).toBe(held.timestamp);
  });

  it("clears the failure metadata after recovery", () => {
    useAtomValue.mockReturnValue(AsyncResult.success("fresh"));
    const query = useEnvironmentQuery(atom);
    expect(query.data).toBe("fresh");
    expect(query.error).toBeNull();
    expect(query.failure).toBeNull();
  });
});

interface Metadata {
  readonly kind: "file" | "directory";
  readonly byteLength?: number;
}

describe("environmentQueryDataAtom", () => {
  it("holds through a refetch that brings the same data back, and passes a change on", () => {
    const loaded = AsyncResult.success<Metadata>(
      { kind: "file", byteLength: 12 },
      { timestamp: 1 },
    );
    const query = Atom.make<AsyncResult.AsyncResult<Metadata, Error>>(loaded);
    const data = environmentQueryDataAtom(query);
    expect(environmentQueryDataAtom(query)).toBe(data);

    const registry = AtomRegistry.make();
    const heard = vi.fn<(value: Metadata | null) => void>();
    const unsubscribe = registry.subscribe(data, heard);
    const first = registry.get(data);
    expect(first).toEqual({ kind: "file", byteLength: 12 });

    registry.set(query, AsyncResult.waiting(loaded));
    registry.set(query, AsyncResult.success({ kind: "file", byteLength: 12 }, { timestamp: 2 }));
    expect(registry.get(data)).toBe(first);
    expect(heard).not.toHaveBeenCalled();

    registry.set(query, AsyncResult.success({ kind: "file", byteLength: 13 }, { timestamp: 3 }));
    expect(heard).toHaveBeenCalledExactlyOnceWith({ kind: "file", byteLength: 13 });

    unsubscribe();
    registry.dispose();
  });
});

describe("useEnvironmentSubscription on an open stream", () => {
  /** Emits `value` once `release` is called, then stays open without completing. */
  function openStream<A>(value: A) {
    const gate = Promise.withResolvers<void>();
    const atom = Atom.make(
      Stream.fromEffect(Effect.promise(() => gate.promise)).pipe(
        Stream.flatMap(() => Stream.concat(Stream.succeed(value), Stream.never)),
      ),
    );
    return { atom, release: () => gate.resolve() };
  }

  function readThrough<A>(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<A>) {
    useAtomValue.mockImplementation((read: Atom.Atom<unknown>) => registry.get(read));
    return registry.mount(atom);
  }

  it.each([
    ["an object", { tasks: ["a"] }],
    ["null", null],
    ["an empty list", []],
  ] as const)(
    "stops pending at the first emission of %s while the stream stays open",
    async (_, value) => {
      const registry = AtomRegistry.make();
      const { atom, release } = openStream<unknown>(value);
      const unmount = readThrough(registry, atom);

      const initial = useEnvironmentSubscription(atom);
      expect(registry.get(atom)._tag).toBe("Initial");
      expect(initial.isPending).toBe(true);
      expect(initial.data).toBeNull();

      release();
      await vi.waitFor(() => expect(registry.get(atom)._tag).toBe("Success"));
      const result = registry.get(atom);
      expect(result.waiting).toBe(true);
      const live = useEnvironmentSubscription(atom);
      expect(live.isPending).toBe(false);
      expect(live.isSuccess).toBe(true);
      expect(live.data).toEqual(value);
      expect(live.error).toBeNull();
      // The unary-query hook reads the same open stream as still pending.
      expect(useEnvironmentQuery(atom).isPending).toBe(true);

      unmount();
      registry.dispose();
    },
  );

  it("reads an ungated open stream's value while it is still waiting", async () => {
    const registry = AtomRegistry.make();
    const atom = Atom.make(Stream.concat(Stream.succeed("first"), Stream.never));
    const unmount = readThrough(registry, atom);
    await vi.waitFor(() => expect(registry.get(atom)._tag).toBe("Success"));
    expect(registry.get(atom).waiting).toBe(true);
    const view = useEnvironmentSubscription(atom);
    expect(view.isPending).toBe(false);
    expect(view.data).toBe("first");
    unmount();
    registry.dispose();
  });

  it("surfaces a failure and stops pending, keeping the last value", async () => {
    const registry = AtomRegistry.make();
    const failed = Atom.make(Stream.fail(new Error("Subscription closed.")));
    const afterValue = Atom.make(
      Stream.concat(Stream.succeed("held"), Stream.fail(new Error("Subscription closed."))),
    );
    const unmountFailed = readThrough(registry, failed);
    const unmountAfterValue = registry.mount(afterValue);
    await vi.waitFor(() => {
      expect(registry.get(failed)._tag).toBe("Failure");
      expect(registry.get(afterValue)._tag).toBe("Failure");
    });

    const failure = useEnvironmentSubscription(failed);
    expect(failure.isPending).toBe(false);
    expect(failure.error).toBe("Subscription closed.");
    expect(failure.data).toBeNull();

    const held = useEnvironmentSubscription(afterValue);
    expect(held.isPending).toBe(false);
    expect(held.error).toBe("Subscription closed.");
    expect(held.data).toBe("held");

    unmountFailed();
    unmountAfterValue();
    registry.dispose();
  });

  it("is not pending without an atom", () => {
    useAtomValue.mockReturnValue(AsyncResult.initial(true));
    expect(useEnvironmentSubscription(null).isPending).toBe(false);
  });
});
