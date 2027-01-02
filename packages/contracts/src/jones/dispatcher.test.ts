import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { ExecutionEnvironmentCapabilities } from "../environment.ts";
import { OrchestratorMcpCapabilitiesResult } from "../orchestratorMcp.ts";
import {
  DISPATCHER_FAILOVER_SYNC_VERSION,
  DISPATCHER_SLOT_VERSION,
  DispatcherDegradation,
  DispatcherFailoverOrder,
  DispatcherHistoryEntry,
  DispatcherSlotState,
} from "./dispatcher.ts";

const encodeCapabilities = Schema.encodeSync(ExecutionEnvironmentCapabilities);

// The same wire values as a client, relay or server that predates failure recovery reads them.
const { failedRun: _failedRun, ...olderDegradation } = DispatcherDegradation.fields;
const decodeOlderDegradation = Schema.decodeUnknownSync(Schema.Struct(olderDegradation));
const {
  recovery: _recovery,
  heldRequests: _heldRequests,
  recoveredRequests: _recoveredRequests,
  history: _history,
  ...olderSlot
} = DispatcherSlotState.fields;
const decodeOlderSlot = Schema.decodeUnknownSync(Schema.Struct(olderSlot));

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

describe("Dispatcher failure recovery wire", () => {
  const at = "2026-12-20T23:22:00.000Z";

  it("keeps a failed-run alert readable by a relay that predates it", () => {
    const known = {
      slot: "primary",
      slotRevision: 3,
      threadId: "dispatcher",
      observedAt: at,
      issue: { status: "needs_reset", reason: "thread_unavailable" },
    };
    const alert = { ...known, failedRun: { runId: "run", state: "a-later-state" } };
    expect(decodeOlderDegradation(alert)).toEqual(known);
    const decode = Schema.decodeUnknownSync(DispatcherDegradation);
    expect(decode(alert)).toEqual(alert);
    expect(decode(known)).toEqual(known);
  });

  it("keeps the slot readable across versions in both directions", () => {
    const known = {
      slot: "primary",
      revision: 3,
      status: "needs_reset",
      issueReason: "run_failed",
      binding: null,
      previousThreadId: null,
      modelSummary: null,
    };
    const state = {
      ...known,
      recovery: { runId: "run", state: "a-later-state" },
      heldRequests: [{ threadId: "retired", runId: "run", failedAt: at, reason: "a-later-reason" }],
      recoveredRequests: [
        {
          fromThreadId: "retired",
          fromMessageId: "sent",
          threadId: "dispatcher",
          messageId: "sent-again",
        },
      ],
      history: [
        {
          threadId: "retired-2",
          threadCreatedAt: "2026-12-20T22:00:00.000Z",
          title: "Dispatcher-12/20 (2)",
          retiredAt: at,
        },
        {
          threadId: "retired-1",
          threadCreatedAt: "2026-12-20T20:00:00.000Z",
        },
      ],
    };
    expect(decodeOlderSlot(state)).toEqual(known);
    const decode = Schema.decodeUnknownSync(DispatcherSlotState);
    expect(decode(state)).toEqual(state);
    expect(decode(known)).toEqual(known);
    expect(decode(known)).not.toHaveProperty("history");

    const decodeEntry = Schema.decodeUnknownSync(DispatcherHistoryEntry);
    expect(
      decodeEntry({
        threadId: "retired-1",
        threadCreatedAt: "2026-12-20T20:00:00.000Z",
      }),
    ).toEqual({
      threadId: "retired-1",
      threadCreatedAt: "2026-12-20T20:00:00.000Z",
    });
    expect(
      decodeEntry({
        threadId: "retired-2",
        threadCreatedAt: "2026-12-20T22:00:00.000Z",
        title: "Dispatcher-12/20",
        retiredAt: at,
      }),
    ).toEqual({
      threadId: "retired-2",
      threadCreatedAt: "2026-12-20T22:00:00.000Z",
      title: "Dispatcher-12/20",
      retiredAt: at,
    });
  });
});
