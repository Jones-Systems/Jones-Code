import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Git from "../../vcs/GitVcsDriver.ts";
import * as TargetNode from "../ordinaryCheckout/CheckoutTargetNode.ts";
import { fixture as managedFixture } from "./ManagedConsumer.testkit.ts";

// Every query CheckoutTargetNode.git issues, in order. The worktree list always runs
// as its own real Git process.
const observationQueries = [
  ["rev-parse", "--is-inside-work-tree"],
  ["rev-parse", "--show-toplevel"],
  ["rev-parse", "--path-format=absolute", "--git-common-dir"],
  ["rev-parse", "--absolute-git-dir"],
  ["symbolic-ref", "--quiet", "HEAD"],
  ["worktree", "list", "--porcelain", "-z"],
  ["rev-parse", "--verify", "HEAD^{commit}"],
] as const;
const registrations = 5;
const batchArgs = [
  "rev-parse",
  "--is-inside-work-tree",
  "--show-toplevel",
  "--path-format=absolute",
  "--git-common-dir",
  "--absolute-git-dir",
  "HEAD^{commit}",
  "--symbolic-full-name",
  "HEAD",
];
// The output line of batchArgs that answers each observation query.
const batchLine = [0, 1, 2, 3, 5, -1, 4] as const;
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

interface Batch {
  readonly cwd: string;
  readonly next: number;
  readonly result: Git.ExecuteGitResult;
  readonly lines: readonly string[];
}

// The managed fixture, with each checkout observation answered by two real Git processes
// instead of seven. Each answer is the exact line its separate query prints. A failed or
// noisy batch, embedded newline, detached HEAD or unexpected order runs the original query.
export const fixture = Effect.map(managedFixture, (f) => {
  // Native loading and baseline work can overlap. Only the next expected query on
  // the same fiber and checkout can consume a line from this observation.
  const pending = new WeakMap<Fiber.Fiber<unknown, unknown>, Batch>();
  const answer = (fiber: Fiber.Fiber<unknown, unknown>, batch: Batch, query: number) => {
    if (query + 1 < observationQueries.length) pending.set(fiber, { ...batch, next: query + 1 });
    return { ...batch.result, stdout: `${batch.lines[batchLine[query]!]}\n` };
  };
  const git = Git.GitVcsDriver.of({
    ...f.git,
    execute: (input) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.fiber;
        const batch = pending.get(fiber);
        pending.delete(fiber);
        if (input.operation !== "CheckoutTarget.observe") return yield* f.git.execute(input);
        const query = observationQueries.findIndex(
          (args) =>
            args.length === input.args.length && args.every((arg, i) => arg === input.args[i]),
        );
        if (query === 0) {
          const result = yield* f.git.execute({ ...input, args: batchArgs });
          const lines = result.stdout.replace(/\n$/, "").split("\n");
          if (
            result.exitCode !== 0 ||
            result.stdoutTruncated ||
            result.stderrTruncated ||
            result.stderr !== "" ||
            // An embedded newline in a path makes the combined response ambiguous.
            lines.length !== 6 ||
            lines[0] !== "true" ||
            !commit.test(lines[4]!)
          )
            return yield* f.git.execute(input);
          return answer(fiber, { cwd: input.cwd, next: 0, result, lines }, 0);
        }
        if (query < 0 || batch?.cwd !== input.cwd || batch.next !== query)
          return yield* f.git.execute(input);
        // A detached HEAD prints "HEAD": run the real symbolic-ref for its exit status.
        if (query === registrations || (query === 4 && !batch.lines[5]!.startsWith("refs/"))) {
          const result = yield* f.git.execute(input);
          pending.set(fiber, { ...batch, next: query + 1 });
          return result;
        }
        return answer(fiber, batch, query);
      }),
  });
  // Build the production observer first so this fixture's layer graph reuses it.
  const observer = TargetNode.layer.pipe(
    Layer.provide(Layer.succeed(Git.GitVcsDriver, git)),
    Layer.provide(NodeServices.layer),
  );
  return { ...f, layer: f.layer.pipe(Layer.provide(observer)) };
});
