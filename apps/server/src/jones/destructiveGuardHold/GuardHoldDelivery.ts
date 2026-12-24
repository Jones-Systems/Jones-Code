import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { DestructiveGuardHold } from "@t3tools/contracts/jones/destructiveGuardHold";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Intake from "../../orchestration-v2/ThreadMessageIntake.ts";
import { guardResultCommandId, guardResultMessageId } from "./resultMessage.ts";

export class GuardHoldDeliveryError extends Schema.TaggedError<GuardHoldDeliveryError>()(
  "GuardHoldDeliveryError",
  { cause: Schema.Defect() },
) {}

/** How the server tells a hold's thread how it ended. A port, so the hold logic runs without a thread. */
export class GuardHoldDelivery extends Context.Service<
  GuardHoldDelivery,
  {
    readonly deliver: (input: {
      readonly hold: DestructiveGuardHold;
      readonly text: string;
      readonly attachments: ReadonlyArray<ChatAttachment>;
    }) => Effect.Effect<void, GuardHoldDeliveryError>;
  }
>()("t3/jones/destructiveGuardHold/GuardHoldDelivery") {}

/** One stable message per hold, so a retry after a lost reply never tells the thread twice. */
export const layer = Layer.effect(
  GuardHoldDelivery,
  Effect.gen(function* () {
    const context =
      yield* Effect.context<Effect.Services<ReturnType<typeof Intake.dispatchCommand>>>();
    return GuardHoldDelivery.of({
      deliver: Effect.fn("GuardHoldDelivery.deliver")(
        function* ({ hold, text, attachments }) {
          yield* Intake.dispatchCommand(
            {
              type: "message.dispatch",
              commandId: CommandId.make(guardResultCommandId(hold.holdId)),
              threadId: hold.threadId,
              messageId: MessageId.make(guardResultMessageId(hold.holdId)),
              createdBy: "system",
              creationSource: "server",
              text,
              attachments: [...attachments],
              dispatchMode: { type: "queue_after_active" },
            },
            { managesProviders: false },
          );
        },
        Effect.provide(context),
        Effect.mapError((cause) => new GuardHoldDeliveryError({ cause })),
      ),
    });
  }),
);
