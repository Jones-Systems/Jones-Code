import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { ExecutionEnvironmentCapabilities } from "../environment.ts";
import { OrchestratorMcpCapabilitiesResult } from "../orchestratorMcp.ts";
import {
  DISPATCHER_FAILOVER_SYNC_VERSION,
  DISPATCHER_SLOT_VERSION,
  DispatcherFailoverOrder,
} from "./dispatcher.ts";

const encodeCapabilities = Schema.encodeSync(ExecutionEnvironmentCapabilities);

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

describe("Dispatcher slot capability", () => {
  const futureVersion = "jones.dispatcher-slot/v2";

  it("decodes a missing, current, or future slot version without failing the descriptor", () => {
    const decode = Schema.decodeUnknownSync(ExecutionEnvironmentCapabilities);
    expect(decode({}).dispatcherSlotVersion).toBeUndefined();
    expect(decode({ dispatcherSlotVersion: DISPATCHER_SLOT_VERSION })).toHaveProperty(
      "dispatcherSlotVersion",
      DISPATCHER_SLOT_VERSION,
    );
    // A newer server stays decodable; its unknown version reads as absent, so v1 RPCs stay off.
    const future = decode({
      dispatcherSlotVersion: futureVersion,
      dispatcherFailoverSyncVersion: DISPATCHER_FAILOVER_SYNC_VERSION,
    });
    expect(future).not.toHaveProperty("dispatcherSlotVersion");
    expect(future.dispatcherFailoverSyncVersion).toBe(DISPATCHER_FAILOVER_SYNC_VERSION);
    expect(encodeCapabilities(future)).not.toHaveProperty("dispatcherSlotVersion");
  });

  it("keeps MCP capability results decodable when a server reports a future slot version", () => {
    const { dispatcherSlotVersion } = OrchestratorMcpCapabilitiesResult.fields.features.fields;
    const decode = Schema.decodeUnknownSync(Schema.Struct({ dispatcherSlotVersion }));
    expect(decode({}).dispatcherSlotVersion).toBeUndefined();
    expect(decode({ dispatcherSlotVersion: DISPATCHER_SLOT_VERSION }).dispatcherSlotVersion).toBe(
      DISPATCHER_SLOT_VERSION,
    );
    expect(decode({ dispatcherSlotVersion: futureVersion })).not.toHaveProperty(
      "dispatcherSlotVersion",
    );
  });
});
