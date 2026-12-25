import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ControlAdmission from "./ControlAdmission.ts";
import * as Arbitrary from "effect/Arbitrary";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

const binding: ControlAdmission.ControlDispatchBinding = {
  instanceId: "codex-a",
  threadId: "logical-a",
  providerSessionId: "session-a",
  providerThreadId: "provider-thread-a",
  providerTurnId: "provider-turn-a",
  runtimeGeneration: "generation-a",
  nativeThreadId: "thread-a",
  nativeTurnId: "turn-a",
};
const target = ControlAdmission.targetFromDispatch(binding);
const nativeBinding = {
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make(binding.instanceId),
  providerSessionId: ProviderSessionId.make(binding.providerSessionId),
  providerThreadId: ProviderThreadId.make(binding.providerThreadId),
  threadId: ThreadId.make(binding.threadId),
  runtimeGeneration: binding.runtimeGeneration,
  nativeThreadId: binding.nativeThreadId,
};

describe("control admission", () => {
  it.effect(
    "holds the native history across accounts and generations while same-producer siblings remain open",
    () =>
      Effect.gen(function* () {
        const admission = yield* ControlAdmission.ControlAdmission;
        const dispatch = yield* admission.begin(binding);
        yield* admission.markUnknown(dispatch);
        yield* admission.assertOpen(target).pipe(Effect.flip);
        yield* admission
          .assertOpen({
            ...target,
            instanceId: "codex-b",
            threadId: "other-alias",
            producer: {
              instanceId: "codex-b",
              providerSessionId: "other-session",
              runtimeGeneration: "next",
            },
          })
          .pipe(Effect.flip);
        const sibling = { ...target, threadId: "logical-b", nativeThreadId: "thread-b" };
        yield* admission.assertOpen(sibling);
        const siblingDispatch = yield* admission.begin({
          ...binding,
          threadId: "logical-b",
          nativeThreadId: "thread-b",
        });
        yield* admission.acknowledge(siblingDispatch, siblingDispatch.binding);
        assert.isFalse(
          yield* admission.acknowledge(dispatch, { ...binding, nativeTurnId: "wrong" }),
        );
        yield* admission.assertOpen(target).pipe(Effect.flip);
        assert.isTrue(yield* admission.acknowledge(dispatch, binding));
        yield* admission.assertOpen(target);
      }).pipe(Effect.provide(ControlAdmission.layer)),
  );

  it.effect("an abandoned producer frees its thread and still fences its own conversation", () =>
    Effect.gen(function* () {
      const admission = yield* ControlAdmission.ControlAdmission;
      yield* admission.markUnknown(yield* admission.begin(binding));
      const fresh = {
        ...target,
        nativeThreadId: "thread-fresh",
        producer: {
          instanceId: binding.instanceId,
          providerSessionId: "session-fresh",
          runtimeGeneration: "generation-fresh",
        },
      };
      yield* admission.assertOpen(fresh).pipe(Effect.flip);
      yield* admission.abandonProducer(binding.providerSessionId, "logical-b");
      yield* admission.assertOpen(fresh).pipe(Effect.flip);
      yield* admission.abandonProducer(binding.providerSessionId, binding.threadId);
      yield* admission.assertOpen(fresh);
      yield* admission.assertOpen(target).pipe(Effect.flip);
      yield* admission
        .assertOpen({ ...fresh, nativeThreadId: binding.nativeThreadId })
        .pipe(Effect.flip);
    }).pipe(Effect.provide(ControlAdmission.layer)),
  );
  it.effect("admits only the exact publication through its own hold", () =>
    Effect.gen(function* () {
      const admission = yield* ControlAdmission.ControlAdmission;
      const hold = yield* admission.holdStartup(target);
      const publication = { hold, binding: nativeBinding };
      const predecessor = { ...target, producer: null, nativeThreadId: null };
      yield* admission.assertOpen(predecessor).pipe(Effect.flip);
      yield* admission.assertOpen(predecessor, publication);
      yield* admission.assertOpen(target, publication);
      yield* admission
        .assertOpen(predecessor, {
          hold,
          binding: { ...nativeBinding, runtimeGeneration: "another-generation" },
        })
        .pipe(Effect.flip);
      const other = yield* admission.holdStartup(target);
      yield* admission.assertOpen(predecessor, publication).pipe(Effect.flip);
      yield* admission.resolveStartup(other, { kind: "not_applied" });
      yield* admission.resolveStartup(hold, { kind: "bound", binding: nativeBinding });
      yield* admission.assertOpen(predecessor, publication).pipe(Effect.flip);
      yield* admission.assertOpen(target);
    }).pipe(Effect.provide(ControlAdmission.layer)),
  );

  it.effect("requires every routing component and the original dispatch object", () =>
    Effect.gen(function* () {
      const admission = yield* ControlAdmission.ControlAdmission;
      const dispatch = yield* admission.begin(binding);
      yield* admission.markUnknown(dispatch);
      for (const key of Object.keys(binding) as Array<keyof typeof binding>)
        assert.isFalse(yield* admission.acknowledge(dispatch, { ...binding, [key]: "wrong" }));
      assert.isFalse(yield* admission.acknowledge({ binding }, binding));
      yield* admission.rejectNonApplying({ binding });
      assert.lengthOf(yield* admission.snapshot(binding.instanceId), 1);
      yield* admission.rejectNonApplying(dispatch);
      yield* admission.markUnknown(dispatch);
      assert.deepEqual(yield* admission.snapshot(binding.instanceId), []);
    }).pipe(Effect.provide(ControlAdmission.layer)),
  );

  it.effect(
    "keeps unknown creation's logical owner across new producers and narrows only on validated identity",
    () =>
      Effect.gen(function* () {
        const admission = yield* ControlAdmission.ControlAdmission;
        const hold = yield* admission.holdStartup({ ...target, nativeThreadId: null });
        yield* admission
          .assertOpen({ ...target, producer: { ...binding, runtimeGeneration: "new" } })
          .pipe(Effect.flip);
        yield* admission
          .assertOpen({ ...target, instanceId: "codex-b", producer: null })
          .pipe(Effect.flip);
        yield* admission
          .assertOpen({ ...target, threadId: "logical-b", nativeThreadId: "thread-b" })
          .pipe(Effect.flip);
        yield* admission.assertOpen({
          ...target,
          threadId: "logical-b",
          nativeThreadId: "thread-b",
          producer: { ...binding, runtimeGeneration: "new" },
        });
        yield* admission.identifyStartup(hold, binding.nativeThreadId);
        yield* admission.assertOpen({
          ...target,
          threadId: "logical-b",
          nativeThreadId: "thread-b",
        });
        yield* admission
          .assertOpen({ ...target, threadId: "different-alias", producer: null })
          .pipe(Effect.flip);
        yield* admission
          .resolveStartup(hold, {
            kind: "bound",
            binding: { ...nativeBinding, runtimeGeneration: "wrong" },
          })
          .pipe(Effect.flip);
        yield* admission.resolveStartup(hold, { kind: "bound", binding: nativeBinding });
        yield* admission.assertOpen(target);
      }).pipe(Effect.provide(ControlAdmission.layer)),
  );

  it.effect(
    "rejects forged startup handles, selector-free requests and unrelated generation retirement",
    () =>
      Effect.gen(function* () {
        const admission = yield* ControlAdmission.ControlAdmission;
        yield* admission
          .assertOpen({
            instanceId: binding.instanceId,
            threadId: null,
            nativeThreadId: null,
            producer: null,
          })
          .pipe(Effect.flip);
        const hold = yield* admission.holdStartup(target);
        yield* admission
          .identifyStartup({} as ControlAdmission.StartupHold, "forged")
          .pipe(Effect.flip);
        yield* admission
          .resolveStartup({} as ControlAdmission.StartupHold, { kind: "not_applied" })
          .pipe(Effect.flip);
        yield* admission.retireGeneration({ ...binding, providerSessionId: "wrong" });
        yield* admission.assertOpen(target).pipe(Effect.flip);
        yield* admission.retireGeneration(binding);
        yield* admission.assertOpen(target);
        yield* admission.resolveStartup(hold, { kind: "not_applied" }).pipe(Effect.flip);
      }).pipe(Effect.provide(ControlAdmission.layer)),
  );

  it.effect("shares obligations across consumers of one environment layer", () =>
    Effect.gen(function* () {
      const owner = yield* ControlAdmission.ControlAdmission;
      const dispatch = yield* owner.begin(binding);
      yield* owner.markUnknown(dispatch);
      yield* Layer.build(
        Layer.effectDiscard(
          Effect.gen(function* () {
            const rebuilt = yield* ControlAdmission.ControlAdmission;
            assert.equal(rebuilt, owner);
            yield* rebuilt.assertOpen(target).pipe(Effect.flip);
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const isolated = yield* ControlAdmission.ControlAdmission;
        yield* isolated.assertOpen(target);
      }).pipe(Effect.provide(Layer.fresh(ControlAdmission.layer)));
    }).pipe(Effect.scoped, Effect.provide(ControlAdmission.layer)),
  );

  it("fences mutation methods while preserving Stop and reconciliation", () => {
    for (const method of [
      "thread/start",
      "thread/resume",
      "thread/fork",
      "turn/start",
      "turn/steer",
      "thread/revert",
    ])
      assert.isTrue(ControlAdmission.isCodexMutation(method, {}));
    assert.isTrue(ControlAdmission.isCodexMutation("thread/goal/set", { status: "active" }));
    assert.isFalse(ControlAdmission.isCodexMutation("thread/goal/set", { status: "paused" }));
    assert.isTrue(
      ControlAdmission.isCodexMutation("thread/goal/set", {
        status: "paused",
        objective: "new work",
      }),
    );
    for (const method of [
      "turn/interrupt",
      "thread/read",
      "thread/goal/get",
      "thread/unsubscribe",
      "server/diagnostics",
    ])
      assert.isFalse(ControlAdmission.isCodexMutation(method, {}));
  });
});

describe("control admission properties", () => {
  type Target = ControlAdmission.ControlAdmissionTarget;
  type Producer = ControlAdmission.ControlProducerKey;
  type Binding = ControlAdmission.ControlDispatchBinding;

  // Fixed seed: every run explores the same command sequences, so a failure always replays.
  const SEED = 20_261_212;
  // `size` lets generated command sequences reach their full length instead of the small default.
  const check = (runs: number, size: number) => ({
    arbitrary: { seed: SEED, runs, size },
    timeout: 60_000,
  });

  const int = (minimum: number, maximum: number) =>
    Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
  const pick = <const A>(values: ReadonlyArray<A>) =>
    Arbitrary.map(int(0, values.length - 1), (index) => values[index]!);

  // Small pools make overlapping threads, native histories and producers collide often.
  const INSTANCES = ["codex-a", "codex-b"] as const;
  const THREADS = ["logical-0", "logical-1", "logical-2"] as const;
  const NATIVES = ["native-0", "native-1", "native-2"] as const;
  const SESSIONS = ["session-0", "session-1"] as const;
  const GENERATIONS = ["generation-0", "generation-1"] as const;
  // Blank selectors are never valid admission evidence.
  const BLANKS = ["", "  "] as const;
  const BINDING_KEYS = [
    "instanceId",
    "threadId",
    "providerSessionId",
    "providerThreadId",
    "providerTurnId",
    "runtimeGeneration",
    "nativeThreadId",
    "nativeTurnId",
  ] as const satisfies ReadonlyArray<keyof Binding>;

  const producerOf = (value: Producer): Producer => ({
    instanceId: value.instanceId,
    providerSessionId: value.providerSessionId,
    runtimeGeneration: value.runtimeGeneration,
  });

  const dispatchBinding: Arbitrary.Arbitrary<Binding> = Arbitrary.map(
    Arbitrary.all([
      pick(INSTANCES),
      pick([...THREADS, ...THREADS, ...THREADS, ...BLANKS]),
      pick([...SESSIONS, ...SESSIONS, ...SESSIONS, ...BLANKS]),
      pick([...GENERATIONS, ...GENERATIONS, ...GENERATIONS, ...BLANKS]),
      pick([...NATIVES, ...NATIVES, ...NATIVES, ...BLANKS]),
      int(0, 1),
    ]),
    ([instanceId, threadId, providerSessionId, runtimeGeneration, nativeThreadId, turn]) => ({
      instanceId,
      threadId,
      providerSessionId,
      providerThreadId: `provider-${threadId.trim() || "blank"}`,
      providerTurnId: `provider-turn-${turn}`,
      runtimeGeneration,
      nativeThreadId,
      nativeTurnId: `native-turn-${turn}`,
    }),
  );

  const target: Arbitrary.Arbitrary<Target> = Arbitrary.map(
    Arbitrary.all([
      pick(INSTANCES),
      pick([null, null, ...THREADS, ...THREADS, BLANKS[0]]),
      pick([null, null, ...NATIVES, ...NATIVES, BLANKS[1]]),
      int(0, 9),
      pick(SESSIONS),
      pick([...GENERATIONS, ...GENERATIONS, ...GENERATIONS, BLANKS[0]]),
    ]),
    ([
      instanceId,
      threadId,
      nativeThreadId,
      producerKind,
      providerSessionId,
      runtimeGeneration,
    ]) => ({
      instanceId,
      threadId,
      nativeThreadId,
      // Mostly the issuing process of this instance; sometimes absent or another instance's.
      producer:
        producerKind < 3
          ? null
          : {
              instanceId:
                producerKind === 3 ? INSTANCES.find((id) => id !== instanceId)! : instanceId,
              providerSessionId,
              runtimeGeneration,
            },
    }),
  );

  const producer: Arbitrary.Arbitrary<Producer> = Arbitrary.map(
    Arbitrary.all([pick(INSTANCES), pick(SESSIONS), pick(GENERATIONS)]),
    ([instanceId, providerSessionId, runtimeGeneration]) => ({
      instanceId,
      providerSessionId,
      runtimeGeneration,
    }),
  );

  /** `ref` selects an issued handle, live or stale, or a forged look-alike past the end. */
  type Command =
    | { readonly _tag: "begin"; readonly binding: Binding }
    | { readonly _tag: "markUnknown"; readonly ref: number }
    | { readonly _tag: "acknowledge"; readonly ref: number; readonly perturb: number }
    | { readonly _tag: "reject"; readonly ref: number }
    | { readonly _tag: "holdStartup"; readonly target: Target }
    | { readonly _tag: "identify"; readonly ref: number; readonly native: string }
    | {
        readonly _tag: "resolve";
        readonly ref: number;
        readonly bound: boolean;
        readonly perturb: number;
      }
    | { readonly _tag: "retire"; readonly producer: Producer }
    | { readonly _tag: "assertOpen"; readonly target: Target }
    | {
        readonly _tag: "publish";
        readonly ref: number;
        readonly perturb: number;
        readonly narrow: boolean;
      };

  const command: Arbitrary.Arbitrary<Command> = Arbitrary.map(
    Arbitrary.all([
      int(0, 99),
      int(0, 15),
      int(0, 15),
      dispatchBinding,
      target,
      producer,
      pick([...NATIVES, ...NATIVES, ...BLANKS]),
    ]),
    ([kind, ref, perturb, binding, target, producer, native]): Command => {
      // Perturbing about half the time keeps exact matches common.
      const field = perturb < 8 ? 0 : perturb - 7;
      if (kind < 16) return { _tag: "begin", binding };
      if (kind < 28) return { _tag: "markUnknown", ref };
      if (kind < 40) return { _tag: "acknowledge", ref, perturb: field };
      if (kind < 46) return { _tag: "reject", ref };
      if (kind < 56) return { _tag: "holdStartup", target };
      if (kind < 64) return { _tag: "identify", ref, native };
      if (kind < 74) return { _tag: "resolve", ref, bound: perturb % 3 !== 0, perturb: field };
      if (kind < 79) return { _tag: "retire", producer };
      if (kind < 89) return { _tag: "assertOpen", target };
      return { _tag: "publish", ref, perturb: field, narrow: perturb % 2 === 0 };
    },
  );

  const sameProducer = (left: Producer | null, right: Producer | null) =>
    left !== null &&
    right !== null &&
    left.instanceId === right.instanceId &&
    left.providerSessionId === right.providerSessionId &&
    left.runtimeGeneration === right.runtimeGeneration;

  const present = (value: string) => value.trim().length > 0;

  /** A selector is absent or non-blank, a producer belongs to the target's instance, and one selects. */
  const isValid = (value: Target) =>
    (value.threadId === null || present(value.threadId)) &&
    (value.nativeThreadId === null || present(value.nativeThreadId)) &&
    (value.producer === null ||
      (value.producer.instanceId === value.instanceId &&
        present(value.producer.providerSessionId) &&
        present(value.producer.runtimeGeneration))) &&
    (value.threadId !== null || value.nativeThreadId !== null || value.producer !== null);

  /**
   * An unresolved obligation holds its logical thread and native history. Until its native
   * identity is known it also holds its exact producer, and a producer-only request always
   * meets an obligation from that producer.
   */
  const overlaps = (held: Target, request: Target) =>
    (held.threadId !== null && held.threadId === request.threadId) ||
    (held.nativeThreadId !== null && held.nativeThreadId === request.nativeThreadId) ||
    ((held.nativeThreadId === null ||
      (request.threadId === null && request.nativeThreadId === null)) &&
      sameProducer(held.producer, request.producer));

  const dispatchTarget = (binding: Binding): Target => ({
    instanceId: binding.instanceId,
    threadId: binding.threadId,
    nativeThreadId: binding.nativeThreadId,
    producer: producerOf(binding),
  });

  const matchesBinding = (held: Target, binding: ProviderRuntimeBinding) =>
    held.nativeThreadId === binding.nativeThreadId &&
    held.threadId === binding.threadId &&
    sameProducer(held.producer, {
      instanceId: binding.providerInstanceId,
      providerSessionId: binding.providerSessionId,
      runtimeGeneration: binding.runtimeGeneration,
    });

  interface DispatchEntry {
    readonly handle: ControlAdmission.ControlDispatch;
    readonly binding: Binding;
    unknown: boolean;
    live: boolean;
  }

  interface HoldEntry {
    readonly handle: ControlAdmission.StartupHold;
    target: Target;
    live: boolean;
  }

  class Model {
    readonly dispatches: Array<DispatchEntry> = [];
    readonly holds: Array<HoldEntry> = [];

    liveDispatches() {
      return this.dispatches.filter((entry) => entry.live);
    }

    liveHolds() {
      return this.holds.filter((entry) => entry.live);
    }

    blocked(request: Target, publishing?: HoldEntry) {
      return (
        !isValid(request) ||
        this.dispatches.some(
          (entry) =>
            entry.live && entry.unknown && overlaps(dispatchTarget(entry.binding), request),
        ) ||
        this.holds.some(
          (entry) => entry.live && entry !== publishing && overlaps(entry.target, request),
        )
      );
    }

    publicationOpen(
      request: Target,
      entry: HoldEntry | undefined,
      binding: ProviderRuntimeBinding,
    ) {
      return (
        entry !== undefined &&
        entry.live &&
        request.instanceId === binding.providerInstanceId &&
        request.threadId === binding.threadId &&
        (request.nativeThreadId === null || request.nativeThreadId === binding.nativeThreadId) &&
        matchesBinding(entry.target, binding) &&
        !this.blocked(request, entry) &&
        !this.blocked(entry.target, entry)
      );
    }
  }

  const runtimeBindingFor = (held: Target, perturb: number): ProviderRuntimeBinding => {
    const exact = {
      threadId: held.threadId ?? THREADS[0],
      providerThreadId: `provider-${held.threadId ?? THREADS[0]}`,
      providerSessionId: held.producer?.providerSessionId ?? SESSIONS[0],
      providerInstanceId: held.producer?.instanceId ?? held.instanceId,
      nativeThreadId: held.nativeThreadId ?? NATIVES[0],
      runtimeGeneration: held.producer?.runtimeGeneration ?? GENERATIONS[0],
    };
    const keys = [
      "threadId",
      "providerSessionId",
      "providerInstanceId",
      "nativeThreadId",
      "runtimeGeneration",
    ] as const;
    const changed = perturb === 0 ? undefined : keys[(perturb - 1) % keys.length];
    const value = (key: (typeof keys)[number]) =>
      key === changed ? `${exact[key]}-other` : exact[key];
    return {
      driver: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make(value("threadId")),
      providerThreadId: ProviderThreadId.make(exact.providerThreadId),
      providerSessionId: ProviderSessionId.make(value("providerSessionId")),
      providerInstanceId: ProviderInstanceId.make(value("providerInstanceId")),
      nativeThreadId: value("nativeThreadId"),
      runtimeGeneration: value("runtimeGeneration"),
    };
  };

  // Every step re-asks these, so a leaked, lost or widened obligation is seen even when the
  // command sequence never asks about it directly.
  const PROBES: ReadonlyArray<Target> = INSTANCES.flatMap((instanceId) =>
    [null, THREADS[0], THREADS[1]].flatMap((threadId) =>
      [null, NATIVES[0]].flatMap((nativeThreadId) =>
        [
          null,
          { instanceId, providerSessionId: SESSIONS[0], runtimeGeneration: GENERATIONS[0] },
          { instanceId, providerSessionId: SESSIONS[1], runtimeGeneration: GENERATIONS[1] },
        ].flatMap((producer) =>
          threadId === null && nativeThreadId === null && producer === null
            ? []
            : [{ instanceId, threadId, nativeThreadId, producer }],
        ),
      ),
    ),
  );

  const fallbackBinding: Binding = {
    instanceId: INSTANCES[0],
    threadId: THREADS[0],
    providerSessionId: SESSIONS[0],
    providerThreadId: `provider-${THREADS[0]}`,
    providerTurnId: "provider-turn-0",
    runtimeGeneration: GENERATIONS[0],
    nativeThreadId: NATIVES[0],
    nativeTurnId: "native-turn-0",
  };

  interface Coverage {
    readonly counts: Map<string, number>;
  }
  const makeCoverage = (): Coverage => ({ counts: new Map() });
  const count = (coverage: Coverage, key: string) =>
    coverage.counts.set(key, (coverage.counts.get(key) ?? 0) + 1);

  // Labels are built only on failure: these checks run tens of thousands of times.
  const isHeld = Schema.is(ControlAdmission.ControlAdmissionHeld);
  const expectHeld = (
    exit: Exit.Exit<unknown, ControlAdmission.ControlAdmissionHeld>,
    instanceId: string,
    label: () => string,
  ) => {
    if (Exit.isSuccess(exit)) return assert.fail(`${label()} was admitted`);
    if (Cause.hasDies(exit.cause)) return assert.fail(`${label()} died instead of holding`);
    const error = Cause.squash(exit.cause);
    if (!isHeld(error) || error.instanceId !== instanceId)
      assert.fail(`${label()} failed with ${String(error)} instead of a hold for ${instanceId}`);
  };
  const expectOpen = (exit: Exit.Exit<unknown, unknown>, label: () => string) => {
    if (Exit.isFailure(exit))
      assert.fail(`${label()} was held: ${String(Cause.squash(exit.cause))}`);
  };

  const runModel = Effect.fnUntraced(function* (
    commands: ReadonlyArray<Command>,
    coverage: Coverage = makeCoverage(),
  ) {
    const admission = yield* ControlAdmission.ControlAdmission;
    const model = new Model();

    const dispatchRef = (ref: number) => {
      const index = ref % (model.dispatches.length + 1);
      return model.dispatches[index];
    };
    const holdRef = (ref: number) => {
      const index = ref % (model.holds.length + 1);
      return model.holds[index];
    };
    const forgedDispatch = (ref: number): ControlAdmission.ControlDispatch => {
      // Structurally identical to an issued handle, but not the object admission issued.
      const original = model.dispatches[ref % Math.max(model.dispatches.length, 1)];
      return { binding: { ...(original?.binding ?? fallbackBinding) } };
    };

    const observe = Effect.fnUntraced(function* () {
      for (const instanceId of INSTANCES) {
        const expected = model
          .liveDispatches()
          .filter((entry) => entry.binding.instanceId === instanceId)
          .map((entry) => ({ binding: entry.binding, unknown: entry.unknown }));
        assert.deepStrictEqual(
          yield* admission.snapshot(instanceId),
          expected,
          `snapshot ${instanceId}`,
        );
      }
      for (const probe of PROBES) {
        const exit = yield* Effect.exit(admission.assertOpen(probe));
        if (model.blocked(probe))
          expectHeld(exit, probe.instanceId, () => `probe ${JSON.stringify(probe)}`);
        else expectOpen(exit, () => `probe ${JSON.stringify(probe)} was held`);
        count(coverage, model.blocked(probe) ? "probe-held" : "probe-open");
      }
      // Fail closed: an unknown outcome always holds its own logical thread and native history.
      for (const entry of model.liveDispatches()) {
        if (!entry.unknown) continue;
        const { instanceId, threadId, nativeThreadId } = entry.binding;
        for (const request of [
          { instanceId, threadId, nativeThreadId: null, producer: null },
          { instanceId, threadId: null, nativeThreadId, producer: null },
        ])
          expectHeld(
            yield* Effect.exit(admission.assertOpen(request)),
            instanceId,
            () => `unknown ${JSON.stringify(entry.binding)} released ${JSON.stringify(request)}`,
          );
      }
      // A live hold admits only its own exact publication.
      for (const entry of model.liveHolds()) {
        const binding = runtimeBindingFor(entry.target, 0);
        const request = {
          instanceId: binding.providerInstanceId,
          threadId: binding.threadId,
          nativeThreadId: null,
          producer: null,
        };
        const exit = yield* Effect.exit(
          admission.assertOpen(request, { hold: entry.handle, binding }),
        );
        if (model.publicationOpen(request, entry, binding))
          expectOpen(exit, () => `publication through ${JSON.stringify(entry.target)}`);
        else
          expectHeld(
            exit,
            request.instanceId,
            () => `publication through ${JSON.stringify(entry.target)}`,
          );
      }
    });

    yield* observe();
    for (const step of commands) {
      switch (step._tag) {
        case "begin": {
          const exit = yield* Effect.exit(admission.begin(step.binding));
          if (model.blocked(dispatchTarget(step.binding))) {
            expectHeld(
              exit,
              step.binding.instanceId,
              () => `begin ${JSON.stringify(step.binding)}`,
            );
            count(coverage, "begin-held");
          } else {
            expectOpen(exit, () => `begin ${JSON.stringify(step.binding)} was held`);
            if (Exit.isSuccess(exit)) {
              assert.deepStrictEqual(exit.value.binding, step.binding);
              model.dispatches.push({
                handle: exit.value,
                binding: { ...step.binding },
                unknown: false,
                live: true,
              });
            }
            count(coverage, "begin-open");
          }
          break;
        }
        case "markUnknown": {
          const entry = dispatchRef(step.ref);
          yield* admission.markUnknown(entry?.handle ?? forgedDispatch(step.ref));
          // A stale or forged handle never revives or creates an obligation.
          if (entry?.live === true) entry.unknown = true;
          count(coverage, entry?.live === true ? "unknown-live" : "unknown-stale");
          break;
        }
        case "acknowledge": {
          const entry = dispatchRef(step.ref);
          const base = entry?.binding ?? forgedDispatch(step.ref).binding;
          const key =
            step.perturb === 0
              ? undefined
              : BINDING_KEYS[(step.perturb - 1) % BINDING_KEYS.length]!;
          const binding = key === undefined ? base : { ...base, [key]: `${base[key]}-other` };
          const acknowledged = yield* admission.acknowledge(
            entry?.handle ?? forgedDispatch(step.ref),
            binding,
          );
          const expected = entry?.live === true && key === undefined;
          assert.strictEqual(acknowledged, expected, `acknowledge ${JSON.stringify(binding)}`);
          if (expected) entry!.live = false;
          count(
            coverage,
            expected ? "ack-exact" : entry?.live === true ? "ack-mismatch" : "ack-stale",
          );
          break;
        }
        case "reject": {
          const entry = dispatchRef(step.ref);
          yield* admission.rejectNonApplying(entry?.handle ?? forgedDispatch(step.ref));
          if (entry !== undefined) entry.live = false;
          count(coverage, "reject");
          break;
        }
        case "holdStartup": {
          const exit = yield* Effect.exit(admission.holdStartup(step.target));
          const holdable =
            isValid(step.target) &&
            (step.target.nativeThreadId !== null ||
              (step.target.threadId !== null && step.target.producer !== null));
          if (!holdable) {
            // Startup uncertainty without its logical owner and producer is a programming error.
            assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause));
            count(coverage, "hold-invalid");
            break;
          }
          expectOpen(exit, () => `hold ${JSON.stringify(step.target)} failed`);
          if (Exit.isSuccess(exit))
            model.holds.push({
              handle: exit.value,
              target: {
                ...step.target,
                producer: step.target.producer && producerOf(step.target.producer),
              },
              live: true,
            });
          count(coverage, "hold");
          break;
        }
        case "identify": {
          const entry = holdRef(step.ref);
          const handle = entry?.handle ?? (Object.freeze({}) as ControlAdmission.StartupHold);
          const exit = yield* Effect.exit(admission.identifyStartup(handle, step.native));
          const accepted =
            entry?.live === true &&
            present(step.native) &&
            (entry.target.nativeThreadId === null || entry.target.nativeThreadId === step.native);
          if (accepted) {
            expectOpen(exit, () => `identify ${step.native} failed`);
            entry.target = { ...entry.target, nativeThreadId: step.native };
            count(coverage, "identify");
          } else {
            // An overlapping identity, blank identity or stale handle changes nothing.
            expectHeld(
              exit,
              entry?.live === true ? entry.target.instanceId : "unknown",
              () => `identify ${JSON.stringify(step.native)}`,
            );
            count(coverage, "identify-refused");
          }
          break;
        }
        case "resolve": {
          const entry = holdRef(step.ref);
          const handle = entry?.handle ?? (Object.freeze({}) as ControlAdmission.StartupHold);
          const binding = runtimeBindingFor(entry?.target ?? PROBES[0]!, step.perturb);
          const exit = yield* Effect.exit(
            admission.resolveStartup(
              handle,
              step.bound ? { kind: "bound", binding } : { kind: "not_applied" },
            ),
          );
          if (entry?.live !== true) {
            expectHeld(exit, "unknown", () => "resolve through a stale handle");
            count(coverage, "resolve-stale");
          } else if (step.bound && !matchesBinding(entry.target, binding)) {
            // A mismatched publication keeps the hold in place.
            expectHeld(exit, entry.target.instanceId, () => `resolve ${JSON.stringify(binding)}`);
            count(coverage, "resolve-mismatch");
          } else {
            expectOpen(exit, () => "resolve failed");
            entry.live = false;
            count(coverage, step.bound ? "resolve-bound" : "resolve-not-applied");
          }
          break;
        }
        case "retire": {
          // Only that exact producer's uncertainty is released.
          let released = 0;
          for (const entry of model.liveDispatches())
            if (sameProducer(producerOf(entry.binding), step.producer)) {
              entry.live = false;
              released++;
            }
          for (const entry of model.liveHolds())
            if (sameProducer(entry.target.producer, step.producer)) {
              entry.live = false;
              released++;
            }
          yield* admission.retireGeneration(step.producer);
          count(coverage, released > 0 ? "retire-released" : "retire-noop");
          break;
        }
        case "assertOpen": {
          const exit = yield* Effect.exit(admission.assertOpen(step.target));
          if (model.blocked(step.target))
            expectHeld(
              exit,
              step.target.instanceId,
              () => `assertOpen ${JSON.stringify(step.target)}`,
            );
          else expectOpen(exit, () => `assertOpen ${JSON.stringify(step.target)} held`);
          count(coverage, model.blocked(step.target) ? "assert-held" : "assert-open");
          break;
        }
        case "publish": {
          const entry = holdRef(step.ref);
          const handle = entry?.handle ?? (Object.freeze({}) as ControlAdmission.StartupHold);
          const binding = runtimeBindingFor(entry?.target ?? PROBES[0]!, step.perturb);
          const request = {
            instanceId: binding.providerInstanceId,
            threadId: binding.threadId,
            nativeThreadId: step.narrow ? binding.nativeThreadId : null,
            producer: null,
          };
          const exit = yield* Effect.exit(admission.assertOpen(request, { hold: handle, binding }));
          if (model.publicationOpen(request, entry, binding)) {
            expectOpen(exit, () => `publication ${JSON.stringify(binding)} held`);
            count(coverage, "publish-open");
          } else {
            expectHeld(exit, request.instanceId, () => `publication ${JSON.stringify(binding)}`);
            count(coverage, "publish-held");
          }
          break;
        }
      }
      yield* observe();
    }

    // Liveness: once every outcome is reconciled, nothing stays held.
    for (const entry of model.liveDispatches()) {
      assert.isTrue(yield* admission.acknowledge(entry.handle, entry.binding));
      entry.live = false;
    }
    for (const entry of model.liveHolds()) {
      yield* admission.resolveStartup(entry.handle, { kind: "not_applied" });
      entry.live = false;
    }
    yield* observe();
    for (const probe of PROBES) yield* admission.assertOpen(probe);
    count(coverage, "reconciled");
    return coverage;
  });

  const commands = Arbitrary.array(command, { minLength: 10, maxLength: 80 });
  const freshAdmission = <A, E>(
    body: Effect.Effect<A, E, ControlAdmission.ControlAdmission>,
  ): Effect.Effect<A, E> => body.pipe(Effect.provide(Layer.fresh(ControlAdmission.layer)));

  describe("control admission stateful model (properties)", () => {
    it.effect.prop(
      "dispatch, unknown, acknowledgement, startup and retirement sequences match the reference model",
      [commands],
      ([sequence]) => freshAdmission(runModel(sequence)),
      check(150, 100),
    );

    it.effect("the sampled sequences reach every admission transition", () =>
      Effect.gen(function* () {
        const coverage = makeCoverage();
        for (const sequence of yield* Arbitrary.sampleEffect(commands, {
          seed: SEED,
          count: 150,
          size: 100,
        }))
          yield* freshAdmission(runModel(sequence, coverage));
        for (const key of [
          "begin-open",
          "begin-held",
          "unknown-live",
          "unknown-stale",
          "ack-exact",
          "ack-mismatch",
          "ack-stale",
          "reject",
          "hold",
          "hold-invalid",
          "identify",
          "identify-refused",
          "resolve-bound",
          "resolve-not-applied",
          "resolve-mismatch",
          "resolve-stale",
          "retire-released",
          "retire-noop",
          "assert-open",
          "assert-held",
          "publish-open",
          "publish-held",
          "probe-open",
          "probe-held",
        ])
          assert.isAbove(coverage.counts.get(key) ?? 0, 0, `${key} was never exercised`);
        assert.strictEqual(coverage.counts.get("reconciled"), 150);
      }),
    );
  });
});
