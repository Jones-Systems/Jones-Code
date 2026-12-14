// oxlint-disable-next-line effecttsgo/node-builtin-import -- The synchronous reader callback must fingerprint large tool output before dispatch.
import * as NodeCrypto from "node:crypto";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

type Turn = CodexSchema.V2ThreadReadResponse__Turn;
type Thread = Pick<CodexSchema.V2ThreadReadResponse["thread"], "id" | "turns" | "status">;

export function itemFingerprint(item: unknown) {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(item)).digest("hex");
}

export interface SilenceObservation {
  readonly progressed: boolean;
  readonly unchanged: () => boolean;
  readonly items: Map<string, string>;
  readonly completed: ReadonlySet<string>;
}

const open = (item: Turn["items"][number]) =>
  "status" in item && !["completed", "failed", "declined", "interrupted"].includes(item.status);

function exactTurn(thread: Thread | undefined, threadId: string, turnId: string) {
  return thread?.id === threadId ? thread.turns.find((turn) => turn.id === turnId) : undefined;
}

// The notification reader must remain free to deliver both the acknowledgment and
// the terminal. Only an interrupted terminal after the fence belongs to our stop.
export const recoverSilentCodexTurn = Effect.fn("CodexSilenceRecovery.probe")(function* <
  ReadError,
  InterruptError,
>(input: {
  readonly threadId: string;
  readonly turnId: string;
  readonly observation: SilenceObservation;
  readonly owns: () => boolean;
  readonly read: Effect.Effect<{ readonly thread: Thread }, ReadError>;
  readonly interrupt: (
    canEnqueue: () => boolean,
    onEnqueued: () => void,
  ) => Effect.Effect<unknown, InterruptError>;
  readonly completeItem: (item: CodexSchema.V2ItemCompletedNotification) => Effect.Effect<void>;
  readonly complete: (turn: CodexSchema.V2TurnCompletedNotification) => Effect.Effect<void>;
  readonly fence: (proof: Deferred.Deferred<void> | undefined) => void;
  readonly fail: (confirmed: boolean) => Effect.Effect<void>;
}) {
  const { threadId, turnId, observation } = input;
  const current = () => input.owns() && observation.unchanged();
  const read = input.read.pipe(
    Effect.timeout("10 seconds"),
    Effect.map(({ thread }) => thread),
    Effect.orElseSucceed(() => undefined),
  );
  const thread = yield* read;
  if (!current()) return "rearm" as const;
  const turn = exactTurn(thread, threadId, turnId);
  if (turn !== undefined && turn.status !== "inProgress") {
    const completedAtMs =
      turn.completedAt == null ? yield* Clock.currentTimeMillis : turn.completedAt * 1000;
    for (const item of turn.items) {
      if (!current()) return "rearm" as const;
      if (!observation.completed.has(item.id) && !open(item))
        yield* input.completeItem({ threadId, turnId, item, completedAtMs });
    }
    if (!current()) return "rearm" as const;
    yield* input.complete({ threadId, turn });
    return;
  }
  if (
    thread?.id === threadId &&
    thread.status.type === "active" &&
    thread.status.activeFlags.some(
      (flag) => flag === "waitingOnApproval" || flag === "waitingOnUserInput",
    )
  )
    return "rearm" as const;
  if (turn !== undefined) {
    let changed = false;
    for (const item of turn.items) {
      const fingerprint = itemFingerprint(item);
      if (observation.items.get(item.id) !== fingerprint) changed = true;
      observation.items.set(item.id, fingerprint);
    }
    if (changed) return "rearm" as const;
  }

  const proof = yield* Deferred.make<void>();
  if (!current()) return "rearm" as const;
  let sent = false;
  const onEnqueued = () => {
    sent = true;
    input.fence(proof);
  };
  return yield* Effect.gen(function* () {
    const acknowledged = yield* input
      .interrupt(current, onEnqueued)
      .pipe(Effect.timeout("10 seconds"), Effect.isSuccess);
    if (!input.owns()) return;
    if (!sent && !observation.unchanged()) return "rearm" as const;
    const confirmed =
      sent &&
      acknowledged &&
      (Deferred.isDoneUnsafe(proof) ||
        Option.isSome(
          yield* Deferred.await(proof).pipe(
            Effect.raceFirst(
              Effect.gen(function* () {
                const followup = exactTurn(yield* read, threadId, turnId);
                if (
                  followup === undefined ||
                  followup.status === "inProgress" ||
                  (followup.itemsView !== undefined && followup.itemsView !== "full") ||
                  followup.items.some(open)
                )
                  return yield* Effect.never;
              }),
            ),
            Effect.timeoutOption("10 seconds"),
          ),
        ));
    if (input.owns()) yield* input.fail(confirmed);
  }).pipe(Effect.ensuring(Effect.sync(() => input.fence(undefined))));
});
