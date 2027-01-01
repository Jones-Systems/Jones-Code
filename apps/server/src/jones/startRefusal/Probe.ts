import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  probeStartAdmission,
  type StartAdmissionState,
} from "../../orchestration-v2/ProviderTurnStartService.ts";

/** The gates could not be read. This never counts as a refusal. */
export class StartAdmissionUnavailable extends Schema.TaggedError<StartAdmissionUnavailable>()(
  "StartAdmissionUnavailable",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Start admission could not be read for thread ${this.threadId}.`;
  }
}

export class Probe extends Context.Service<
  Probe,
  {
    readonly check: (threadId: ThreadId) => Effect.Effect<StartAdmissionState>;
  }
>()("t3/jones/startRefusal/Probe") {}

export const layer = Layer.effect(
  Probe,
  Effect.gen(function* () {
    const services =
      yield* Effect.context<Effect.Services<ReturnType<typeof probeStartAdmission>>>();
    return Probe.of({
      check: Effect.fn("Probe.check")((threadId: ThreadId) =>
        probeStartAdmission(threadId).pipe(Effect.provide(services)),
      ),
    });
  }),
);
