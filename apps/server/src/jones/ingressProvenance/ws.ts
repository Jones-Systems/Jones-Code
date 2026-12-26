import {
  MessageOriginsError,
  type MessageOriginsListInput,
} from "@t3tools/contracts/jones/ingressProvenance";
import { MESSAGE_ORIGINS_RPC_METHODS } from "@t3tools/contracts/jones/messageOriginsRpc";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import {
  IngressProvenanceService,
  type IngressProvenanceError,
} from "./IngressProvenanceService.ts";
import { type IngressSessionIdentity, classifyIngressSession } from "./principal.ts";

const mapOriginsError = () => new MessageOriginsError({ code: "storage_unavailable" });

/**
 * Exposes read-only per-thread message origin RPCs (`messageOrigins.list` and
 * `messageOrigins.subscribe`) and a small hook that strips and records optional
 * `ingressProvenance` on V2 `message.dispatch` before upstream intake runs.
 */
export const messageOriginsRpcHandlers = Effect.fn("messageOriginsRpcHandlers")(function* () {
  const service = Option.getOrUndefined(yield* Effect.serviceOption(IngressProvenanceService));
  const unavailable = Effect.fail(mapOriginsError());
  return {
    [MESSAGE_ORIGINS_RPC_METHODS.list]: (input: MessageOriginsListInput) =>
      service === undefined
        ? unavailable
        : service.listMessageOrigins(input.threadId).pipe(
            Effect.map((origins) => ({ threadId: input.threadId, origins })),
            Effect.mapError(mapOriginsError),
          ),
    [MESSAGE_ORIGINS_RPC_METHODS.subscribe]: (input: MessageOriginsListInput) =>
      service === undefined
        ? Stream.fromEffect(unavailable)
        : service.subscribeMessageOrigins(input.threadId).pipe(Stream.mapError(mapOriginsError)),
  };
});

/**
 * Strips `ingressProvenance` from V2 `message.dispatch` so upstream command intake and persisted
 * event logs never carry Jones fields, recording explicit claims in `jones_ingress_provenance`
 * capped by the authenticated session before dispatch runs.
 */
export const makeV2MessageIngressPreparer = Effect.fn("makeV2MessageIngressPreparer")(function* () {
  const service = Option.getOrUndefined(yield* Effect.serviceOption(IngressProvenanceService));
  return (
    command: OrchestrationV2Command,
    session: IngressSessionIdentity,
  ): Effect.Effect<OrchestrationV2Command, IngressProvenanceError> => {
    if (command.type !== "message.dispatch") {
      return Effect.succeed(command);
    }
    const { ingressProvenance, ...upstreamCommand } = command;
    if (ingressProvenance === undefined || service === undefined) {
      return Effect.succeed(upstreamCommand);
    }
    return service
      .recordMessageIngress({
        commandId: command.commandId,
        messageId: command.messageId,
        threadId: command.threadId,
        claimed: ingressProvenance,
        principal: classifyIngressSession(session),
      })
      .pipe(Effect.as(upstreamCommand));
  };
});
