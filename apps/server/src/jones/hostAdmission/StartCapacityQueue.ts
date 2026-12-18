import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

/** Process-local eligibility only. Durable pending order and retry deadlines stay in the outbox. */
export interface StartCapacityHold {
  readonly blocked: () => boolean;
  readonly cancel: Effect.Effect<void>;
  readonly recheckAt: DateTime.Utc;
}

export function makeStartCapacityQueue() {
  const pending = new Map<string, StartCapacityHold>();

  return {
    park: (id: string, hold: StartCapacityHold) => pending.set(id, hold),
    claimed: (id: string) => pending.delete(id),
    cancel: (id: string) => {
      const hold = pending.get(id);
      pending.delete(id);
      return hold?.cancel ?? Effect.void;
    },
    // Claim and deadline probes must exclude the same rows or idle lanes spin on overdue work.
    snapshot: (now: DateTime.Utc) => {
      const excluded: string[] = [];
      let recheckAt: DateTime.Utc | undefined;
      for (const [id, hold] of pending) {
        if (!DateTime.isLessThan(now, hold.recheckAt)) {
          pending.delete(id);
        } else if (hold.blocked()) {
          excluded.push(id);
          recheckAt =
            recheckAt === undefined ? hold.recheckAt : DateTime.min(recheckAt, hold.recheckAt);
        }
      }
      return { excluded, recheckAt };
    },
  };
}
