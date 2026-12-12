import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { makeLocalFileTracer, type TraceRecord } from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { makeSessionResidencyObserver } from "./ProviderSessionResidency.ts";

const capture = (run: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const records: TraceRecord[] = [];
    const tracer = yield* makeLocalFileTracer({
      filePath: "unused",
      maxBytes: 1024,
      maxFiles: 1,
      batchWindowMs: 10_000,
      sampleRoutineSpans: true,
      sink: {
        filePath: "unused",
        push: (record) => records.push(record),
        flush: Effect.void,
        flushSync: () => {},
        close: () => Effect.void,
      },
    });
    yield* run.pipe(
      Effect.annotateSpans({ session: "private-ambient" }),
      Effect.withTracer(tracer),
    );
    return records.filter((record) => record.name === "ProviderSessionManager.residency");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("samples resident sessions once per trigger window and keeps idle pins within idle", () =>
  Effect.gen(function* () {
    const sessions = new Map([
      ["private-session", { busyTurns: new Set(["private-turn", "second"]), pinnedSinceMs: null }],
      ["idle", { busyTurns: new Set<string>(), pinnedSinceMs: null }],
      ["pinned", { busyTurns: new Set<string>(), pinnedSinceMs: 0 }],
    ]);
    const observe = makeSessionResidencyObserver(Effect.succeed(sessions));
    const records = yield* capture(
      Effect.gen(function* () {
        yield* observe("mark_busy");
        yield* observe("mark_busy");
        yield* observe("idle_deferred");
        sessions.clear();
        yield* observe("removed");
        yield* TestClock.adjust("5 seconds");
        yield* observe("mark_busy");
      }),
    );
    const counts = { resident: 3, breakdown: "complete", busy: 1, idle: 2, pinnedIdle: 1 };
    assert.deepEqual(
      records.map((record) => record.attributes),
      [
        { trigger: "mark_busy", ...counts },
        { trigger: "idle_deferred", ...counts },
        { trigger: "removed", resident: 0, breakdown: "complete", busy: 0, idle: 0, pinnedIdle: 0 },
        {
          trigger: "mark_busy",
          resident: 0,
          breakdown: "complete",
          busy: 0,
          idle: 0,
          pinnedIdle: 0,
        },
      ],
    );
    assert.notInclude(JSON.stringify(records), "private-");
  }),
);

it.effect("reports only the exact total above the breakdown limit without inspecting entries", () =>
  Effect.gen(function* () {
    const oversized = {
      get busyTurns(): never {
        throw new Error("must not read turn state");
      },
      pinnedSinceMs: null,
    };
    const entries = new Map<string, typeof oversized>();
    for (let i = 0; i < 257; i++) entries.set(String(i), oversized);
    const observe = makeSessionResidencyObserver(Effect.succeed(entries));
    const records = yield* capture(observe("opened"));
    assert.deepEqual(
      records.map((record) => record.attributes),
      [{ trigger: "opened", resident: 257, breakdown: "omitted" }],
    );
  }),
);

it.effect("an observation defect cannot fail a lifecycle operation", () =>
  Effect.gen(function* () {
    const observe = makeSessionResidencyObserver(Effect.die("unavailable"));
    const result = yield* observe("mark_idle").pipe(Effect.as("continued"));
    assert.equal(result, "continued");
  }),
);
