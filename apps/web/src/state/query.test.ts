import { PullRequestOperationError } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const { useAtomValue, refresh } = vi.hoisted(() => ({
  useAtomValue: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue,
  useAtomRefresh: () => refresh,
}));

import { environmentQueryDataAtom, useEnvironmentQuery } from "./query";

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
