import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Tool from "effect/ai/Tool";
import { resolveTarget } from "./target.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as RemoteAdmissionIntake from "./RemoteAdmissionIntake.ts";
import { screensRemoteOperation } from "./operations.ts";

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

export const wrap = Effect.fn("RemoteAdmissionMcp.wrap")(function* <E>(
  tool: Tool.Any,
  handler: (params: object) => Effect.Effect<unknown, E>,
) {
  const intake = yield* Effect.serviceOption(RemoteAdmissionIntake.RemoteAdmissionIntake);
  if (Option.isNone(intake)) return handler;
  const services = yield* Effect.context<never>();
  const decodeParameters = Schema.decodeUnknownEffect(
    tool.parametersSchema as Schema.Codec<unknown>,
  );
  const failureSchema = tool.failureSchema as Schema.Codec<unknown>;
  const isDeclaredFailure = Schema.is(failureSchema);
  const failureJson = Schema.toCodecJson(failureSchema);
  const encodeFailure = Schema.encodeUnknownEffect(failureJson);
  const decodeFailure = Schema.decodeUnknownEffect(failureJson);
  intake.value.register(
    tool.name,
    (params, invocation) =>
      decodeParameters(params).pipe(
        Effect.mapError((cause) => new RemoteAdmissionIntake.RemoteAdmissionIntakeError({ cause })),
        Effect.flatMap((decoded) =>
          handler(decoded as object).pipe(
            Effect.mapError((error) =>
              isOrchestratorMcpFailure(error)
                ? error
                : isDeclaredFailure(error)
                  ? new RemoteAdmissionIntake.RemoteAdmissionDeclaredFailure({ value: error })
                  : new RemoteAdmissionIntake.RemoteAdmissionIntakeError({ cause: error }),
            ),
          ),
        ),
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provide(services),
      ),
    (params, invocation) =>
      resolveTarget(params, invocation).pipe(
        Effect.provide(services),
        Effect.mapError((cause) => new RemoteAdmissionIntake.RemoteAdmissionIntakeError({ cause })),
      ),
    {
      encode: (value) =>
        encodeFailure(value).pipe(
          Effect.mapError(
            (cause) => new RemoteAdmissionIntake.RemoteAdmissionIntakeError({ cause }),
          ),
        ),
      decode: (value) =>
        decodeFailure(value).pipe(
          Effect.mapError(
            (cause) => new RemoteAdmissionIntake.RemoteAdmissionIntakeError({ cause }),
          ),
        ),
    },
  );
  return (params: object) =>
    Effect.gen(function* () {
      const invocation = yield* McpInvocationContext.McpInvocationContext;
      if (
        invocation.client === undefined ||
        !screensRemoteOperation(
          tool.name,
          params as Record<string, unknown>,
          Context.get(tool.annotations, Tool.Readonly),
        )
      )
        return yield* handler(params);
      return yield* intake.value
        .invoke(tool.name, params as Record<string, unknown>, invocation, {
          allowDeclaredFailure: true,
        })
        .pipe(
          Effect.catchTags({
            RemoteAdmissionDeclaredFailure: (failure) => Effect.fail(failure.value as E),
          }),
        );
    });
});
