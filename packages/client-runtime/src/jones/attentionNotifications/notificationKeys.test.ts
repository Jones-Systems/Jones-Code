import { describe, expect, it, vi } from "@effect/vitest";

import {
  createNotificationHandleRegistry,
  deliveredNotificationKey,
  resolvedRequestKeys,
} from "./notificationKeys.ts";

describe("deliveredNotificationKey", () => {
  it("keys a request by environment and request id, so back-to-back requests in one run differ", () => {
    const first = deliveredNotificationKey({
      environmentId: "env-1",
      requestId: "req-1",
      runId: "run-1",
      status: "input",
    });
    const second = deliveredNotificationKey({
      environmentId: "env-1",
      requestId: "req-2",
      runId: "run-1",
      status: "input",
    });
    expect(first).toBe("env-1:req-1");
    expect(second).toBe("env-1:req-2");
    expect(first).not.toBe(second);
  });

  it("falls back to the run and status only when there is no request id", () => {
    expect(
      deliveredNotificationKey({
        environmentId: "env-1",
        requestId: null,
        runId: "run-9",
        status: "failed",
      }),
    ).toBe("run-9:failed");
    expect(
      deliveredNotificationKey({
        environmentId: "env-1",
        requestId: null,
        runId: null,
        status: "limited",
      }),
    ).toBe(":limited");
  });

  it("does not collide across environments that reuse a request id", () => {
    const a = deliveredNotificationKey({
      environmentId: "env-a",
      requestId: "req-1",
      runId: null,
      status: "input",
    });
    const b = deliveredNotificationKey({
      environmentId: "env-b",
      requestId: "req-1",
      runId: null,
      status: "input",
    });
    expect(a).not.toBe(b);
  });
});

describe("notification handle registry", () => {
  const handle = () => ({ close: vi.fn() });

  it("closes only the resolved request's notification", () => {
    const registry = createNotificationHandleRegistry();
    const one = handle();
    const two = handle();
    registry.retain("env-1:req-1", one, undefined);
    registry.retain("env-1:req-2", two, undefined);
    expect(registry.close("env-1:req-1")).toBe(true);
    expect(one.close).toHaveBeenCalledTimes(1);
    expect(two.close).not.toHaveBeenCalled();
    expect(registry.size()).toBe(1);
    expect(registry.close("env-1:req-1")).toBe(false);
    expect(one.close).toHaveBeenCalledTimes(1);
  });

  it("closes a replaced notification under the same key but not when re-retaining the same handle", () => {
    const registry = createNotificationHandleRegistry();
    const first = handle();
    const second = handle();
    registry.retain("k", first, undefined);
    registry.retain("k", first, undefined);
    expect(first.close).not.toHaveBeenCalled();
    registry.retain("k", second, undefined);
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).not.toHaveBeenCalled();
    expect(registry.size()).toBe(1);
  });

  it("forgets a closed notification without closing it, but not once a newer one took its key", () => {
    const registry = createNotificationHandleRegistry();
    const first = handle();
    const second = handle();
    registry.retain("k", first, undefined);
    registry.retain("k", second, undefined);
    expect(registry.forget("k", first)).toBe(false);
    expect(registry.has("k")).toBe(true);
    expect(registry.forget("k", second)).toBe(true);
    expect(registry.has("k")).toBe(false);
    expect(second.close).not.toHaveBeenCalled();
  });

  it("closes by the metadata it was retained with", () => {
    const registry = createNotificationHandleRegistry<{ close(): void }, { thread: string }>();
    const a = handle();
    const b = handle();
    const c = handle();
    registry.retain("env-1:req-1", a, { thread: "t1" });
    registry.retain("env-1:req-2", b, { thread: "t2" });
    registry.retain("env-1:req-3", c, { thread: "t1" });
    expect(registry.closeWhere((_key, meta) => meta.thread === "t1")).toBe(2);
    expect(a.close).toHaveBeenCalledTimes(1);
    expect(c.close).toHaveBeenCalledTimes(1);
    expect(b.close).not.toHaveBeenCalled();
    expect(registry.size()).toBe(1);
  });
});

describe("resolvedRequestKeys", () => {
  it("names the prior request when a thread moves off it", () => {
    expect(
      resolvedRequestKeys({ environmentId: "env-1", priorRequestId: "req-1", nextRequestId: null }),
    ).toEqual(["env-1:req-1"]);
    expect(
      resolvedRequestKeys({
        environmentId: "env-1",
        priorRequestId: "req-1",
        nextRequestId: "req-2",
      }),
    ).toEqual(["env-1:req-1"]);
  });

  it("names nothing while the same request stays pending or none was pending", () => {
    expect(
      resolvedRequestKeys({
        environmentId: "env-1",
        priorRequestId: "req-1",
        nextRequestId: "req-1",
      }),
    ).toEqual([]);
    expect(
      resolvedRequestKeys({ environmentId: "env-1", priorRequestId: null, nextRequestId: "req-1" }),
    ).toEqual([]);
    expect(
      resolvedRequestKeys({
        environmentId: "env-1",
        priorRequestId: undefined,
        nextRequestId: null,
      }),
    ).toEqual([]);
  });
});
