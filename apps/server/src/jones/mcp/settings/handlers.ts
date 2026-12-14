import * as Effect from "effect/Effect";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Settings from "../../settings/AgentSettingsService.ts";
import { AgentSettingsToolkit } from "./tools.ts";

// Lower-level parse failures can contain settings values. Keep them in the domain only.
const publicFailure = <A, R>(effect: Effect.Effect<A, Settings.AgentSettingsError, R>) =>
  effect.pipe(
    Effect.catchTags({
      AgentSettingsError: ({ code, key, message }) =>
        Effect.fail({
          _tag: "AgentSettingsError" as const,
          code,
          ...(key === undefined ? {} : { key }),
          message,
        }),
    }),
  );

export const layer = McpToolAccess.toLayer(
  AgentSettingsToolkit,
  Effect.gen(function* () {
    const settings = yield* Settings.AgentSettingsService;
    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    return {
      t3_settings_read: McpToolAccess.reads((input) => settings.read(input).pipe(publicFailure)),
      t3_settings_update: McpToolAccess.writesEnvironment((input, check) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const update = check.pipe(Effect.andThen(settings.update(input).pipe(publicFailure)));
          return yield* scope.thread === undefined
            ? update
            : executor.withLock(scope.thread.threadId, update);
        }),
      ),
    };
  }),
);
