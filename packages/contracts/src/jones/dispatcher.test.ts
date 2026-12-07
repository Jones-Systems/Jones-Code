import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { ExecutionEnvironmentCapabilities } from "../environment.ts";
import { DISPATCHER_FAILOVER_SYNC_VERSION, DispatcherFailoverOrder } from "./dispatcher.ts";

describe("Dispatcher failover sync wire", () => {
  it("negotiates with older descriptors and validates bounded, uniquely ordered host lists", () => {
    const decodeCapabilities = Schema.decodeUnknownSync(ExecutionEnvironmentCapabilities);
    expect(decodeCapabilities({}).dispatcherFailoverSyncVersion).toBeUndefined();
    expect(
      decodeCapabilities({ dispatcherFailoverSyncVersion: DISPATCHER_FAILOVER_SYNC_VERSION }),
    ).toHaveProperty("dispatcherFailoverSyncVersion", DISPATCHER_FAILOVER_SYNC_VERSION);
    const order = {
      environmentIds: ["vps", "mini"],
      revision: 4,
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const decodeOrder = Schema.decodeUnknownSync(DispatcherFailoverOrder);
    expect(decodeOrder(order)).toEqual(order);
    expect(() => decodeOrder({ ...order, environmentIds: ["vps", " vps "] })).toThrow();
    expect(() => decodeOrder({ ...order, revision: Number.MAX_SAFE_INTEGER + 1 })).toThrow();
  });
});
