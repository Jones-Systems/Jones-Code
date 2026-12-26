import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as References from "effect/References";

type Trigger = "opened" | "removed" | "mark_busy" | "mark_idle" | "idle_deferred";

interface ResidentSession {
  readonly busyTurns: { readonly size: number };
  readonly pinnedSinceMs: number | null;
}

const maxBreakdownEntries = 256;
const sampleIntervalMs = 5_000;

function counts(sessions: ReadonlyMap<string, ResidentSession>) {
  const resident = sessions.size;
  if (resident > maxBreakdownEntries) return { resident, breakdown: "omitted" };

  let busy = 0;
  let pinnedIdle = 0;
  // A recorded idle deferral can outlast the work that caused it until the next recheck.
  for (const entry of sessions.values()) {
    if (entry.busyTurns.size > 0) busy++;
    else if (entry.pinnedSinceMs !== null) pinnedIdle++;
  }
  return { resident, breakdown: "complete", busy, idle: resident - busy, pinnedIdle };
}

export function makeSessionResidencyObserver(
  readSessions: Effect.Effect<ReadonlyMap<string, ResidentSession>>,
) {
  // Separate windows let an open and its first busy turn both be seen. Only sampled
  // snapshots get a short span, since the idle recheck's enclosing span can stay open.
  const lastSample = new Map<Trigger, number>();
  return Effect.fnUntraced(function* (trigger: Trigger) {
    const now = yield* Clock.currentTimeMillis;
    const last = lastSample.get(trigger);
    if (last !== undefined && now >= last && now - last < sampleIntervalMs) return;
    lastSample.set(trigger, now);
    const snapshot = counts(yield* readSessions);
    yield* Effect.void.pipe(
      Effect.withSpan("ProviderSessionManager.residency", {
        root: true,
        attributes: { trigger, ...snapshot },
      }),
      // Keep caller-specific annotations and links out of this aggregate.
      Effect.provideService(References.TracerSpanAnnotations, {}),
      Effect.provideService(References.TracerSpanLinks, []),
    );
  }, Effect.ignoreCause());
}
