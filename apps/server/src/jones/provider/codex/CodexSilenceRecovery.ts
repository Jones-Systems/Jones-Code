// oxlint-disable-next-line effecttsgo/node-builtin-import -- The synchronous reader callback must fingerprint large tool output before dispatch.
import * as NodeCrypto from "node:crypto";
import type * as CodexSchema from "effect-codex-app-server/schema";
import { silenceItemKey, type SilenceThread as Thread } from "./CodexSilenceHistory.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

type Turn = CodexSchema.V2ThreadReadResponse__Turn;
type Item = Turn["items"][number];
type Completion = CodexSchema.V2TurnCompletedNotification;

export function itemFingerprint(item: unknown) {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(item)).digest("hex");
}

export interface SilenceObservation {
  readonly progressed: boolean;
  readonly unchanged: () => boolean;
  readonly items: Map<string, string>;
  readonly progress: () => void;
}

const open = (item: Item) =>
  "status" in item && !["completed", "failed", "declined", "interrupted"].includes(item.status);

// One ledger per bound turn context. The adapter serializes application and
// the commit below under the same permit for live and recovered items.
export function makeCodexTurnEvidence() {
  const applied = new Set<string>();
  const writers = new Set<string>();
  return {
    writers,
    observe(item: Item) {
      if (open(item) && !applied.has(silenceItemKey(item))) writers.add(item.id);
      return writers.has(item.id);
    },
    apply: <E, R>(item: Item, handle: Effect.Effect<void, E, R>) =>
      Effect.suspend(() =>
        applied.has(silenceItemKey(item))
          ? Effect.void
          : handle.pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (open(item)) writers.add(item.id);
                  else {
                    applied.add(silenceItemKey(item));
                    if ("status" in item) writers.delete(item.id);
                  }
                }),
              ),
            ),
      ),
  };
}

// A turn can end before its commands. A partial terminal cannot even tell us
// which commands are missing. Only exact completion or unambiguous closure
// releases that producer's binding. No shared producer is stopped here.
export function makeCodexSilenceFences<Producer extends object>() {
  const fences = new WeakMap<
    Producer,
    Map<
      string,
      {
        turnId: string;
        writers: Set<string>;
        incomplete: boolean;
      }
    >
  >();
  return {
    hold(
      producer: Producer,
      threadId: string,
      turnId: string,
      writers: Set<string>,
      incomplete: boolean,
    ) {
      if (!incomplete && writers.size === 0) return;
      const byThread = fences.get(producer) ?? new Map();
      byThread.set(threadId, { turnId, writers, incomplete });
      fences.set(producer, byThread);
    },
    blocked(producer: Producer, threadId?: string) {
      const byThread = fences.get(producer);
      return threadId === undefined ? !!byThread?.size : byThread?.has(threadId) === true;
    },
    closed(producer: Producer, threadId: string) {
      fences.get(producer)?.delete(threadId);
    },
    terminal(producer: Producer, { threadId, turn }: Completion) {
      const byThread = fences.get(producer);
      const fence = byThread?.get(threadId);
      if (!fence || fence.turnId !== turn.id || turn.itemsView !== "full") return;
      fence.incomplete = false;
      for (const item of turn.items) {
        if (open(item)) fence.writers.add(item.id);
        else if ("status" in item) fence.writers.delete(item.id);
      }
      if (!fence.writers.size) byThread?.delete(threadId);
    },
    completed(
      producer: Producer,
      { threadId, turnId, item }: CodexSchema.V2ItemCompletedNotification,
    ) {
      const byThread = fences.get(producer);
      const fence = byThread?.get(threadId);
      if (!fence || fence.turnId !== turnId || !("status" in item) || open(item)) return;
      fence.writers.delete(item.id);
      if (!fence.incomplete && !fence.writers.size) byThread?.delete(threadId);
    },
  };
}

export interface SilenceStop {
  terminal?: Completion;
}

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
  readonly track: (item: Item) => Effect.Effect<void>;
  readonly writers: ReadonlySet<string>;
  readonly delivered: () => boolean;
  readonly completeItem: (item: CodexSchema.V2ItemCompletedNotification) => Effect.Effect<void>;
  readonly observeTerminal: (turn: Completion) => Effect.Effect<void>;
  readonly complete: (turn: Completion) => Effect.Effect<void>;
  readonly fence: (stop: SilenceStop | undefined) => void;
  readonly fail: (confirmed: boolean, dropped: boolean, incomplete: boolean) => Effect.Effect<void>;
}) {
  const { threadId, turnId, observation } = input;
  const current = () => input.owns() && observation.unchanged();
  const read = input.read.pipe(
    Effect.timeout("10 seconds"),
    Effect.map(({ thread }) => (thread.id === threadId ? thread : undefined)),
    Effect.orElseSucceed(() => undefined),
  );
  const exact = (thread?: Thread) => thread?.turns.find((turn) => turn.id === turnId);
  const stop: SilenceStop = {};
  // Both probes must reconcile real results, including provider failures. An
  // interrupted notification alone is not proof of command termination.
  const reconcile = Effect.fnUntraced(function* (turn: Turn, acknowledged?: boolean) {
    const stillCurrent = acknowledged === undefined ? current : input.owns;
    if (turn.itemsView !== "full") {
      for (const item of turn.items) if (open(item)) yield* input.track(item);
      yield* input.fail(false, false, true);
      return;
    }
    const completedAtMs =
      turn.completedAt == null ? yield* Clock.currentTimeMillis : turn.completedAt * 1000;
    for (const item of turn.items) {
      if (!stillCurrent()) return "rearm" as const;
      if (open(item)) yield* input.track(item);
      else yield* input.completeItem({ threadId, turnId, item, completedAtMs });
    }
    if (!stillCurrent()) return "rearm" as const;
    const payload = { threadId, turn };
    if (acknowledged !== undefined && turn.status === "interrupted") stop.terminal = payload;
    yield* input.observeTerminal(payload);
    if (acknowledged === undefined || turn.status !== "interrupted") {
      yield* input.complete(payload);
      return;
    }
    const delivered = input.delivered() || turn.items.some((item) => item.type === "userMessage");
    yield* input.fail(
      acknowledged && delivered && input.writers.size === 0 && !turn.items.some(open),
      !delivered,
      false,
    );
  });

  const thread = yield* read;
  if (!current()) return "rearm" as const;
  const turn = exact(thread);
  if (turn && turn.status !== "inProgress") return yield* reconcile(turn);
  if (
    thread?.status.type === "active" &&
    thread.status.activeFlags.some(
      (flag) => flag === "waitingOnApproval" || flag === "waitingOnUserInput",
    )
  )
    return "rearm" as const;
  if (turn) {
    let changed = false;
    for (const item of turn.items) {
      if (open(item)) yield* input.track(item);
      else if (input.writers.has(item.id)) {
        yield* input.completeItem({
          threadId,
          turnId,
          item,
          completedAtMs: yield* Clock.currentTimeMillis,
        });
      }
      const fingerprint = itemFingerprint(item);
      if (observation.items.get(item.id) !== fingerprint) {
        changed = true;
        if (item.type === "agentMessage" || item.type === "reasoning") observation.progress();
      }
      observation.items.set(item.id, fingerprint);
    }
    if (changed || turn.items.some(open)) return "rearm" as const;
    if (turn.itemsView !== "full") return yield* input.fail(false, false, true);
  }
  if (!current()) return "rearm" as const;
  if (input.writers.size) return yield* input.fail(false, false, true);
  let sent = false;
  return yield* Effect.gen(function* () {
    const acknowledged = yield* input
      .interrupt(current, () => {
        sent = true;
        input.fence(stop);
      })
      .pipe(Effect.timeout("10 seconds"), Effect.isSuccess);
    if (!input.owns()) return;
    if (!sent && !observation.unchanged()) return "rearm" as const;
    const followup = sent ? exact(yield* read) : undefined;
    if (!input.owns()) return;
    if (followup && followup.status !== "inProgress")
      return yield* reconcile(followup, acknowledged);
    for (const item of followup?.items ?? []) if (open(item)) yield* input.track(item);
    if (!followup && stop.terminal?.turn.itemsView === "full")
      return yield* reconcile(stop.terminal.turn, acknowledged);
    yield* input.fail(false, false, true);
  }).pipe(
    Effect.ensuring(
      Effect.suspend(() => {
        input.fence(undefined);
        // Stop may have claimed the turn between notification and RPC acknowledgement.
        // The native handler rechecks the exact binding under its terminalization permit.
        return stop.terminal && !input.owns() ? input.complete(stop.terminal) : Effect.void;
      }),
    ),
  );
});
