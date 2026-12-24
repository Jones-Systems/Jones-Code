/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import * as Effect from "effect/Effect";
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
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  return { ...gt, useMessages: () => gt.mSource };
});

import { useEnvironmentQuery, useEnvironmentSubscription } from "./query";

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

describe("useEnvironmentSubscription on an open stream", () => {
  it.each([
    ["an object", { tasks: ["a"] }],
    ["null", null],
    ["an empty list", []],
  ] as const)(
    "stops pending and reports a success at the first emission of %s",
    async (_, value) => {
      const registry = AtomRegistry.make();
      const { atom, release } = openStream<unknown>(value);
      const unmount = readThrough(registry, atom);

      const initial = useEnvironmentSubscription(atom);
      expect(registry.get(atom)._tag).toBe("Initial");
      expect(initial.isPending).toBe(true);
      expect(initial.successResult).toBeNull();
      expect(initial.data).toBeNull();

      release();
      await vi.waitFor(() => expect(registry.get(atom)._tag).toBe("Success"));
      const result = registry.get(atom);
      expect(result.waiting).toBe(true);
      const live = useEnvironmentSubscription(atom);
      expect(live.isPending).toBe(false);
      expect(live.isSuccess).toBe(true);
      expect(live.data).toEqual(value);
      expect(live.successResult).toBe(result);
      expect(live.error).toBeNull();
      // The unary-query hook reads the same open stream as still pending with no settled success.
      const query = useEnvironmentQuery(atom);
      expect(query.isPending).toBe(true);
      expect(query.successResult).toBeNull();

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
    expect(view.successResult?.value).toBe("first");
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
    expect(failure.successResult).toBeNull();
    expect(failure.data).toBeNull();

    const held = useEnvironmentSubscription(afterValue);
    expect(held.isPending).toBe(false);
    expect(held.error).toBe("Subscription closed.");
    expect(held.successResult).toBeNull();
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
