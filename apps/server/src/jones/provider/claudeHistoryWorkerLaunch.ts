import type {
  ForkSessionOptions,
  GetSubagentMessagesOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

const encodeOptions = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface ClaudeHistoryWorkerInput {
  readonly method: "forkSession" | "getSessionMessages" | "getSubagentMessages";
  readonly sessionId: string;
  readonly options?:
    | ForkSessionOptions
    | (GetSubagentMessagesOptions & { readonly agentId: string });
  readonly environment: NodeJS.ProcessEnv;
}

// The SDK reads CLAUDE_CONFIG_DIR from process.env. Isolate custom homes in a
// worker so concurrent providers keep the server's environment.
// runClaudeWorker owns the span. The server result cache pins this launch and its entrypoints.
export const launchClaudeHistoryWorker = Effect.fnUntraced(function* (
  input: ClaudeHistoryWorkerInput,
) {
  const path = yield* Path.Path;
  const fromSource = import.meta.url.endsWith(".ts");
  // A single executable hosts the worker itself; it has no sibling script.
  const workerArguments = (yield* HostProcess.IsExecutable)
    ? ["__claude-history"]
    : [
        ...(fromSource ? ["--experimental-strip-types"] : []),
        yield* path.fromFileUrl(
          new URL(
            fromSource ? "../../claude-history-worker.ts" : "./claude-history-worker.mjs",
            import.meta.url,
          ),
        ),
      ];
  const executablePath = yield* HostProcess.ExecutablePath;
  return yield* spawnAndCollect(
    executablePath,
    ChildProcess.make(
      executablePath,
      [...workerArguments, input.method, input.sessionId, encodeOptions(input.options ?? {})],
      {
        env: {
          ...input.environment,
          ELECTRON_RUN_AS_NODE: "1",
        },
      },
    ),
    // Complete session histories have no status-probe size limit; stderr stays bounded.
    input.method === "forkSession" ? undefined : { maxStdoutBytes: Number.POSITIVE_INFINITY },
  ).pipe(Effect.timeout("30 seconds"));
});
