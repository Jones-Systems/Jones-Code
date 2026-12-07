import { CommandId, MessageId, type ExternalRequestTarget } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Hex from "effect/encoding/Hex";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as Intake from "../../orchestration-v2/ThreadMessageIntake.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { recordIngress } from "../ingressProvenance/store.ts";
import { externalLinkLabel, frameExternalRequest } from "./framing.ts";
import { ExternalDispatchTarget } from "./lineageCommit.ts";
import type { StoredRequest } from "./store.ts";

export const externalDispatchIdentities = (requestId: string) => ({
  commandId: CommandId.make(`jones:external-request:${requestId}:dispatch`),
  messageId: MessageId.make(`jones:external-request:${requestId}:message`),
});

export class ExternalRequestDeliveryError extends Schema.TaggedError<ExternalRequestDeliveryError>()(
  "ExternalRequestDeliveryError",
  {},
) {}

export class ExternalRequestDelivery extends Context.Service<
  ExternalRequestDelivery,
  {
    readonly deliver: (
      request: StoredRequest,
      revalidate: (
        target: ExternalRequestTarget,
      ) => Effect.Effect<boolean, ExternalRequestDeliveryError>,
    ) => Effect.Effect<"dispatched" | "failed", ExternalRequestDeliveryError>;
  }
>()("t3/jones/externalRequests/ExternalRequestDelivery") {}

export const layer = Layer.effect(
  ExternalRequestDelivery,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService;
    const random = yield* SecureRandom.SecureRandom;
    const sql = yield* SqlClient.SqlClient;
    const context =
      yield* Effect.context<Effect.Services<ReturnType<typeof Intake.dispatchCommand>>>();
    return ExternalRequestDelivery.of({
      deliver: Effect.fnUntraced(
        function* (request, revalidate) {
          const decision = request.decision;
          if (decision?.decision !== "approve" || decision.target === undefined)
            return "failed" as const;
          const { target } = decision;
          const { commandId, messageId } = externalDispatchIdentities(request.requestId);
          // Check the receipt before the target. A thread can archive after a committed dispatch.
          const receipt = Option.getOrUndefined(yield* threads.getCommandReceipt(commandId));
          if (receipt !== undefined)
            return receipt.status === "accepted" ? ("dispatched" as const) : ("failed" as const);
          if (!(yield* revalidate(target))) return "failed" as const;
          const nonce = Hex.encode(yield* random.randomBytes(24));
          yield* recordIngress({
            commandId,
            messageId,
            threadId: target.threadId,
            principalKind: "unknown",
            provenance: {
              channel: "unattested",
              trustTier: "unattested",
              originLabel: `External · ${externalLinkLabel(request.linkLabel)}`,
              externalRequestId: request.requestId,
            },
            recordedAt: decision.decidedAt,
          }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
          const result = yield* Intake.dispatchCommand(
            {
              type: "message.dispatch",
              commandId,
              messageId,
              threadId: target.threadId,
              createdBy: "system",
              creationSource: "server",
              text: frameExternalRequest({
                payload: request.payload,
                linkLabel: request.linkLabel,
                risk: request.risk,
                signals: request.riskSignals,
                ...(decision.ownerNote === undefined ? {} : { ownerNote: decision.ownerNote }),
                nonce,
              }),
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            },
            { managesProviders: false },
          ).pipe(
            Effect.provide(context),
            Effect.provideService(ExternalDispatchTarget, target),
            Effect.result,
          );
          if (result._tag === "Success") return "dispatched" as const;
          const committed = Option.getOrUndefined(yield* threads.getCommandReceipt(commandId));
          if (committed !== undefined)
            return committed.status === "accepted" ? ("dispatched" as const) : ("failed" as const);
          switch (result.failure._tag) {
            case "OrchestratorCommandRejectedError":
            case "OrchestratorCommandPreviouslyRejectedError":
            case "OrchestratorThreadMessagesBlockedError":
            case "OrchestratorSubagentThreadReadOnlyError":
              return "failed" as const;
            default:
              return yield* new ExternalRequestDeliveryError();
          }
        },
        Effect.mapError(() => new ExternalRequestDeliveryError()),
      ),
    });
  }),
);
