import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const decodeFrame = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optional(Schema.Number),
      method: Schema.String,
      params: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            idempotencyKey: Schema.optional(Schema.String),
            creditId: Schema.optional(Schema.String),
          }),
        ),
      ),
    }),
  ),
);
const encodeFrame = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

type CodexAnswer =
  | "answers"
  | "loses the answer"
  | "never gets it"
  | "exits"
  | "answers something new"
  | "has nothing to reset"
  | "has none left"
  | "refuses";

/**
 * A ChatGPT account with banked resets behind an in-memory `codex app-server`. As Codex documents,
 * a repeated request ID never uses a second reset and answers `alreadyRedeemed`.
 */
export const makeCodexResets = (codexHome = "/codex-home") => {
  const spentBy = new Map<string, string>();
  const requests: Array<{ readonly requestId: string; readonly creditId: string | undefined }> = [];
  const state = {
    accountId: "workspace-1" as string | null,
    email: "one@example.com",
    codex: "answers" as CodexAnswer,
    /** Codex falls back to a bare count when it can't read the list. */
    lists: true,
    readFails: false,
    /** Runs once Codex has been asked for a reset. */
    onConsume: () => {},
    credits: [
      { id: "credit-late", expiresAt: 3_000 as number | null, status: "available" },
      { id: "credit-soon", expiresAt: 2_000 as number | null, status: "available" },
      { id: "credit-busy", expiresAt: 1_000 as number | null, status: "redeeming" },
      { id: "credit-forever", expiresAt: null as number | null, status: "available" },
    ],
  };
  const available = () => {
    const spent = new Set(spentBy.values());
    return state.credits.filter(({ id, status }) => status === "available" && !spent.has(id));
  };

  const use = (requestId: string, creditId: string | undefined) => {
    if (spentBy.has(requestId)) return "alreadyRedeemed";
    const credit = available().find(({ id }) => creditId === undefined || id === creditId);
    if (!credit) return "noCredit";
    spentBy.set(requestId, credit.id);
    return "reset";
  };

  const results: Record<string, () => unknown> = {
    initialize: () => ({
      codexHome,
      platformFamily: "unix",
      platformOs: "linux",
      userAgent: "codex/0.180.0",
    }),
    "account/read": () => ({
      account: { type: "chatgpt", email: state.email, planType: "pro" },
      requiresOpenaiAuth: true,
    }),
    "account/rateLimits/read": () => ({
      accountId: state.accountId,
      rateLimits: { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300 } },
      rateLimitResetCredits: {
        availableCount: available().length,
        credits: state.lists
          ? state.credits
              .filter(({ id }) => ![...spentBy.values()].includes(id))
              .map((credit) => ({ ...credit, grantedAt: 1, resetType: "codexRateLimits" }))
          : null,
      },
    }),
    "config/read": () => ({ config: {}, origins: {} }),
    "configRequirements/read": () => ({ requirements: null }),
    "model/list": () => ({ data: [] }),
    "skills/list": () => ({ data: [] }),
    "plugin/installed": () => ({ marketplaces: [], marketplaceLoadErrors: [] }),
  };

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand" || !command.args.includes("app-server")) {
        return yield* PlatformError.badArgument({
          module: "ChildProcessSpawner",
          method: "spawn",
          description: "Only the app-server is faked",
        });
      }
      const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const exit = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1)).pipe(
        Effect.andThen(Queue.end(output)),
        Effect.asVoid,
      );
      yield* Effect.addFinalizer(() => exit);
      const write = (frame: unknown) =>
        encodeFrame(frame).pipe(
          Effect.flatMap((line) => Queue.offer(output, new TextEncoder().encode(`${line}\n`))),
          Effect.asVoid,
        );
      const answer = Effect.fnUntraced(function* (line: string) {
        const { id, method, params } = yield* decodeFrame(line);
        if (id === undefined) return;
        if (state.readFails && method === "account/rateLimits/read") {
          return yield* write({ id, error: { code: -32603, message: "failed to fetch limits" } });
        }
        if (method !== "account/rateLimitResetCredit/consume") {
          return yield* write({ id, result: results[method]?.() ?? {} });
        }
        const { codex } = state;
        const requestId = params?.idempotencyKey ?? "";
        const creditId = params?.creditId;
        requests.push({ requestId, creditId });
        state.onConsume();
        if (codex === "refuses") {
          return yield* write({ id, error: { code: -32600, message: "authentication required" } });
        }
        if (codex === "never gets it") {
          return yield* write({ id, error: { code: -32603, message: "failed to consume" } });
        }
        if (codex === "has nothing to reset" || codex === "has none left") {
          const outcome = codex === "has none left" ? "noCredit" : "nothingToReset";
          return yield* write({ id, result: { outcome } });
        }
        const outcome = use(requestId, creditId);
        if (codex === "exits") return yield* exit;
        if (codex === "loses the answer") {
          return yield* write({ id, error: { code: -32603, message: "consume timed out" } });
        }
        yield* write({
          id,
          result: { outcome: codex === "answers something new" ? "resetLater" : outcome },
        });
      });
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_000),
        exitCode: Deferred.await(exited),
        exitStatus: Effect.map(Deferred.await(exited), (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
        kill: () => exit,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: string | Uint8Array) =>
          Effect.forEach(
            (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
              .split("\n")
              .filter(Boolean),
            (line) => answer(line).pipe(Effect.orDie),
            { discard: true },
          ),
        ),
        stdout: Stream.fromQueue(output),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { state, spawner, requests, available, spent: () => [...spentBy.values()] };
};
