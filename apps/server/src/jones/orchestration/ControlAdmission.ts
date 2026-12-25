import type { ProviderRuntimeBinding } from "@t3tools/contracts/jones/providerRuntimeIdentity";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class ControlAdmissionHeld extends Schema.TaggedError<ControlAdmissionHeld>()(
  "ControlAdmissionHeld",
  { instanceId: Schema.String },
) {
  override get message(): string {
    return "A previous provider request has an unknown outcome for this conversation; new work is held until it is reconciled.";
  }
}

export interface ControlProducerKey {
  readonly instanceId: string;
  readonly providerSessionId: string;
  readonly runtimeGeneration: string;
}

export interface ControlAdmissionTarget {
  readonly instanceId: string;
  readonly threadId: string | null;
  readonly nativeThreadId: string | null;
  readonly producer: ControlProducerKey | null;
}

declare const startupHoldBrand: unique symbol;
export interface StartupHold {
  readonly [startupHoldBrand]: true;
}

// A provider can use the hold it owns only while completing its binding publication.
export const CurrentStartupPublication = Context.Reference<StartupHold | undefined>(
  "jones/orchestration/CurrentStartupPublication",
  { defaultValue: () => undefined },
);

export const startupPublicationFor = Effect.fn("ControlAdmission.startupPublicationFor")(function* (
  binding: ProviderRuntimeBinding | undefined,
  original: OrchestrationV2ProviderThread,
) {
  yield* Effect.annotateCurrentSpan(routineSpan);
  const hold = yield* CurrentStartupPublication;
  return hold !== undefined &&
    binding !== undefined &&
    binding.providerThreadId === original.id &&
    binding.providerSessionId === original.providerSessionId &&
    binding.driver === original.driver
    ? { hold, binding }
    : undefined;
});

export interface ControlDispatchBinding extends ControlProducerKey {
  readonly threadId: string;
  readonly providerThreadId: string;
  readonly providerTurnId: string;
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
}

export interface ControlDispatch {
  readonly binding: ControlDispatchBinding;
}

export const targetFromDispatch = (binding: ControlDispatchBinding): ControlAdmissionTarget => ({
  instanceId: binding.instanceId,
  threadId: binding.threadId,
  nativeThreadId: binding.nativeThreadId,
  producer: binding,
});

export function isCodexMutation(method: unknown, params: unknown): boolean {
  if (method === "thread/goal/set") {
    return !(
      typeof params === "object" &&
      params !== null &&
      "status" in params &&
      params.status === "paused" &&
      Object.keys(params).every((key) => key === "threadId" || key === "status")
    );
  }
  return (
    typeof method === "string" &&
    [
      "thread/start",
      "thread/resume",
      "thread/fork",
      "thread/unarchive",
      "thread/revert",
      "thread/rollback",
      "thread/inject_items",
      "thread/compact/start",
      "thread/goal/clear",
      "turn/start",
      "turn/steer",
    ].includes(method)
  );
}

const sameProducer = (left: ControlProducerKey | null, right: ControlProducerKey | null) =>
  left !== null &&
  right !== null &&
  left.instanceId === right.instanceId &&
  left.providerSessionId === right.providerSessionId &&
  left.runtimeGeneration === right.runtimeGeneration;
const matchesPublishedBinding = (target: ControlAdmissionTarget, binding: ProviderRuntimeBinding) =>
  target.nativeThreadId === binding.nativeThreadId &&
  target.threadId === binding.threadId &&
  sameProducer(target.producer, {
    instanceId: binding.providerInstanceId,
    providerSessionId: binding.providerSessionId,
    runtimeGeneration: binding.runtimeGeneration,
  });
const validTarget = (target: ControlAdmissionTarget) => {
  const selector = (id: string | null) =>
    id === null || (typeof id === "string" && id.trim().length > 0);
  if (!selector(target.threadId) || !selector(target.nativeThreadId)) return false;
  const producer = target.producer;
  if (
    producer !== null &&
    (producer.instanceId !== target.instanceId ||
      producer.providerSessionId.trim().length === 0 ||
      producer.runtimeGeneration.trim().length === 0)
  )
    return false;
  return target.threadId !== null || target.nativeThreadId !== null || producer !== null;
};
const conflicts = (held: ControlAdmissionTarget, target: ControlAdmissionTarget) =>
  (held.threadId !== null && held.threadId === target.threadId) ||
  (held.nativeThreadId !== null && held.nativeThreadId === target.nativeThreadId) ||
  // Unknown creation retains both its logical alias and its exact issuing process.
  ((held.nativeThreadId === null || (target.threadId === null && target.nativeThreadId === null)) &&
    sameProducer(held.producer, target.producer));

export class ControlAdmission extends Context.Service<
  ControlAdmission,
  {
    readonly assertOpen: (
      target: ControlAdmissionTarget,
      publication?: { readonly hold: StartupHold; readonly binding: ProviderRuntimeBinding },
    ) => Effect.Effect<void, ControlAdmissionHeld>;
    readonly begin: (
      binding: ControlDispatchBinding,
    ) => Effect.Effect<ControlDispatch, ControlAdmissionHeld>;
    readonly markUnknown: (dispatch: ControlDispatch) => Effect.Effect<void>;
    readonly acknowledge: (
      dispatch: ControlDispatch,
      binding: ControlDispatchBinding,
    ) => Effect.Effect<boolean>;
    readonly rejectNonApplying: (dispatch: ControlDispatch) => Effect.Effect<void>;
    readonly holdStartup: (target: ControlAdmissionTarget) => Effect.Effect<StartupHold>;
    readonly identifyStartup: (
      hold: StartupHold,
      nativeThreadId: string,
    ) => Effect.Effect<void, ControlAdmissionHeld>;
    readonly resolveStartup: (
      hold: StartupHold,
      resolution:
        | { readonly kind: "not_applied" }
        | { readonly kind: "bound"; readonly binding: ProviderRuntimeBinding },
    ) => Effect.Effect<void, ControlAdmissionHeld>;
    // Only verified physical exit of this full producer key retires its uncertainty.
    readonly retireGeneration: (producer: ControlProducerKey) => Effect.Effect<void>;
    /**
     * A person let this thread start without proof that the producer ended. Its unknown requests
     * keep fencing the producer and its conversation, but no longer the thread's other work.
     */
    readonly abandonProducer: (providerSessionId: string, threadId: string) => Effect.Effect<void>;
    readonly snapshot: (instanceId: string) => Effect.Effect<
      ReadonlyArray<{
        readonly binding: ControlDispatchBinding;
        readonly unknown: boolean;
      }>
    >;
  }
>()("t3/jones/orchestration/ControlAdmission") {}

export const layer = Layer.sync(ControlAdmission, () => {
  const dispatches = new Map<ControlDispatch, boolean>();
  const startups = new Map<StartupHold, ControlAdmissionTarget>();
  const abandoned = new Set<string>();
  const abandonedKey = (providerSessionId: string, threadId: string | null) =>
    JSON.stringify([providerSessionId, threadId]);
  const heldTarget = (held: ControlAdmissionTarget): ControlAdmissionTarget =>
    held.producer !== null &&
    abandoned.has(abandonedKey(held.producer.providerSessionId, held.threadId))
      ? { ...held, threadId: null }
      : held;
  const blocked = (target: ControlAdmissionTarget, publishing?: StartupHold) =>
    !validTarget(target) ||
    Array.from(dispatches).some(
      ([dispatch, unknown]) =>
        unknown && conflicts(heldTarget(targetFromDispatch(dispatch.binding)), target),
    ) ||
    Array.from(startups).some(
      ([hold, held]) => hold !== publishing && conflicts(heldTarget(held), target),
    );
  const fail = (instanceId: string) => Effect.fail(new ControlAdmissionHeld({ instanceId }));
  return ControlAdmission.of({
    assertOpen: Effect.fn("ControlAdmission.assertOpen")((target, publication) =>
      Effect.suspend(() => {
        if (publication === undefined)
          return blocked(target) ? fail(target.instanceId) : Effect.void;
        const { hold, binding } = publication;
        const held = startups.get(hold);
        if (
          held === undefined ||
          target.instanceId !== binding.providerInstanceId ||
          target.threadId !== binding.threadId ||
          (target.nativeThreadId !== null && target.nativeThreadId !== binding.nativeThreadId) ||
          !matchesPublishedBinding(held, binding) ||
          blocked(target, hold) ||
          blocked(held, hold)
        )
          return fail(target.instanceId);
        return Effect.void;
      }),
    ),
    begin: Effect.fn("ControlAdmission.begin")((binding) =>
      Effect.suspend(() => {
        if (blocked(targetFromDispatch(binding))) return fail(binding.instanceId);
        const dispatch: ControlDispatch = { binding: { ...binding } };
        dispatches.set(dispatch, false);
        return Effect.succeed(dispatch);
      }),
    ),
    markUnknown: Effect.fn("ControlAdmission.markUnknown")((dispatch) =>
      Effect.sync(() => {
        if (dispatches.has(dispatch)) dispatches.set(dispatch, true);
      }),
    ),
    acknowledge: Effect.fn("ControlAdmission.acknowledge")((dispatch, binding) =>
      Effect.sync(() => {
        if (!dispatches.has(dispatch)) return false;
        for (const key of Object.keys(dispatch.binding) as Array<keyof ControlDispatchBinding>) {
          if (dispatch.binding[key] !== binding[key]) return false;
        }
        dispatches.delete(dispatch);
        return true;
      }),
    ),
    rejectNonApplying: Effect.fn("ControlAdmission.rejectNonApplying")((dispatch) =>
      Effect.sync(() => {
        dispatches.delete(dispatch);
      }),
    ),
    holdStartup: Effect.fn("ControlAdmission.holdStartup")((target) =>
      Effect.sync(() => {
        const hold = Object.freeze({}) as StartupHold;
        // A missing native ID must retain a logical owner and producer, never an account veto.
        if (
          !validTarget(target) ||
          (target.nativeThreadId === null && (target.threadId === null || target.producer === null))
        )
          throw new Error("Startup uncertainty requires its logical thread and exact producer.");
        startups.set(hold, {
          ...target,
          producer: target.producer === null ? null : { ...target.producer },
        });
        return hold;
      }),
    ),
    identifyStartup: Effect.fn("ControlAdmission.identifyStartup")((hold, nativeThreadId) =>
      Effect.suspend(() => {
        const target = startups.get(hold);
        if (
          target === undefined ||
          nativeThreadId.trim().length === 0 ||
          (target.nativeThreadId !== null && target.nativeThreadId !== nativeThreadId)
        )
          return fail(target?.instanceId ?? "unknown");
        startups.set(hold, { ...target, nativeThreadId });
        return Effect.void;
      }),
    ),
    resolveStartup: Effect.fn("ControlAdmission.resolveStartup")((hold, resolution) =>
      Effect.suspend(() => {
        const target = startups.get(hold);
        if (target === undefined) return fail("unknown");
        if (resolution.kind === "bound" && !matchesPublishedBinding(target, resolution.binding))
          return fail(target.instanceId);
        startups.delete(hold);
        return Effect.void;
      }),
    ),
    retireGeneration: Effect.fn("ControlAdmission.retireGeneration")((producer) =>
      Effect.sync(() => {
        for (const dispatch of dispatches.keys()) {
          if (sameProducer(dispatch.binding, producer)) dispatches.delete(dispatch);
        }
        for (const [hold, target] of startups) {
          if (sameProducer(target.producer, producer)) startups.delete(hold);
        }
      }),
    ),
    abandonProducer: Effect.fn("ControlAdmission.abandonProducer")((providerSessionId, threadId) =>
      Effect.sync(() => {
        abandoned.add(abandonedKey(providerSessionId, threadId));
      }),
    ),
    snapshot: Effect.fn("ControlAdmission.snapshot")((instanceId) =>
      Effect.sync(() =>
        Array.from(dispatches).flatMap(([dispatch, unknown]) =>
          dispatch.binding.instanceId === instanceId
            ? [{ binding: { ...dispatch.binding }, unknown }]
            : [],
        ),
      ),
    ),
  });
});
