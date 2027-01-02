import { beforeEach, vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  RunId,
  ThreadId,
  MessageId,
  EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import { QUEUED_STEER_BATCH_LIMITS } from "@t3tools/contracts/jones/queuedSteerBatch";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { EnvironmentSupervisor } from "../../connection/supervisor.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../../connection/model.ts";
import { RpcPermissionGuard } from "../../rpc/client.ts";
import type { WsRpcProtocolClient } from "../../rpc/protocol.ts";
import type { RpcSession } from "../../rpc/session.ts";
import { promoteQueuedBatch } from "./commands.ts";

let currentConfig: ServerConfig;
const dispatchCommand = vi.fn();

const rpcSession: RpcSession = {
  client: {
    [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (payload: unknown) =>
      Effect.sync(() => dispatchCommand(payload)).pipe(Effect.as({ sequence: 1 })),
  } as unknown as WsRpcProtocolClient,
  initialConfig: Effect.sync(() => currentConfig),
  subscribeServerConfig: () => {
    throw new Error("unused");
  },
  ready: Effect.void,
  probe: Effect.void,
  socketOpened: Effect.void,
  inboundFrames: Effect.succeed(0),
  awaitingReply: Effect.succeed(false),
  closed: Effect.never,
};

const supervisor = Layer.mergeAll(
  Layer.effect(
    EnvironmentSupervisor,
    Effect.gen(function* () {
      return EnvironmentSupervisor.of({
        target: new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("batch-test"),
          label: "Synthetic batch environment",
          httpBaseUrl: "https://batch.example.test",
          wsBaseUrl: "wss://batch.example.test/ws",
        }),
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(rpcSession)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
    }),
  ),
  Layer.succeed(RpcPermissionGuard, { authorize: () => Effect.void }),
);

const input = {
  commandId: CommandId.make("batch-command"),
  threadId: ThreadId.make("thread"),
  targetRunId: RunId.make("active"),
  items: Array.from({ length: 22 }, (_, i) => ({
    queuedRunId: RunId.make(`queued-${i}`),
    messageId: MessageId.make(`message-${i}`),
    messageUpdatedAt: "2026-10-20T12:00:00.000Z",
  })),
};

beforeEach(() => {
  dispatchCommand.mockReset();
  currentConfig = {
    environment: { capabilities: { queuedSteerBatch: QUEUED_STEER_BATCH_LIMITS } },
  } as ServerConfig;
});

describe("batch command", () => {
  it.effect("dispatches one batch RPC with all message versions and the caller identity", () =>
    Effect.gen(function* () {
      yield* promoteQueuedBatch(input);
      expect(dispatchCommand).toHaveBeenCalledExactlyOnceWith({
        ...input,
        type: "queued-message.promote-batch-to-steer",
      });
    }).pipe(Effect.provide(supervisor)),
  );

  it.effect("refuses a server without capability and never falls back to per-row calls", () =>
    Effect.gen(function* () {
      currentConfig = { environment: { capabilities: {} } } as ServerConfig;
      expect(yield* Effect.exit(promoteQueuedBatch(input))).toMatchObject({ _tag: "Failure" });
      expect(dispatchCommand).not.toHaveBeenCalled();
    }).pipe(Effect.provide(supervisor)),
  );
});
