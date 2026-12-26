import { ClientLaunchSuccess } from "@t3tools/contracts/jones/clientLaunch";
import type { RemoteAdmissionLaunchResult } from "@t3tools/contracts/jones/remoteAdmissionReview";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { OrchestratorMcpThreadWaitResult } from "@t3tools/contracts/orchestratorMcp";
import * as Schedule from "effect/Schedule";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Signals from "./OriginSignals.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as OriginPeerBindings from "./OriginPeerBindings.ts";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { assertUnfenced as assertLocalLaunchUnfenced } from "../mcp/clientLaunch/ClientLaunchKeys.ts";
import type { Caller } from "../../mcp/threadAccess.ts";
import {
  decodeLaunchResult,
  encodeIntent,
  encodeReturnBinding,
  intent,
  makeOriginStore,
  originConflict,
  type InlineReply,
  type ObservationRow,
  type ReturnBinding,
} from "./OriginStore.ts";

export const NOTICE_WAIT_MS = 24 * 60 * 60 * 1000;
export const waitForRemoteLaunchCompletion = <E, R>(
  wait: Effect.Effect<OrchestratorMcpThreadWaitResult, E, R>,
) =>
  wait.pipe(
    Effect.repeat({ while: (result) => result.timedOut, schedule: Schedule.spaced("1 second") }),
    Effect.timeoutOption(NOTICE_WAIT_MS),
    Effect.map(Option.getOrUndefined),
  );

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
const replayedAtOrigin = Symbol("replayedAtOrigin");
export const isOriginLaunchReplay = (result: ClientLaunchSuccess): boolean =>
  replayedAtOrigin in result;

export const launchResultDetail = (result: RemoteAdmissionLaunchResult) =>
  `Creation: ${result.stages.creation}; availability: ${result.stages.availability}; initial message: ${result.stages.initialMessage}; preparation: ${result.stages.preparation}; provider: ${result.stages.providerProgress}; reason: ${result.reasonCode}.`;

const admissionNotice = {
  held: "The linked launch was awaiting owner input when last observed.",
  evaluating: "The receiver was evaluating admission when last observed.",
  passed: "The receiver's admission checks had passed when last observed.",
  approved: "The receiver had approved admission when last observed.",
  dispatching: "The receiver was dispatching the launch when last observed.",
  dispatched: "The receiver had dispatched the launch when last observed.",
  denied: "The receiver had denied admission when last observed.",
  cancelled: "The receiver had cancelled admission when last observed.",
};
const observationNotice = (
  state: ObservationRow["state"],
  lastObserved: ReturnType<typeof intent>["lastObserved"],
  isSending: boolean,
): string => {
  switch (state) {
    case "closed_unknown":
      return "Observation closed with the linked launch outcome unknown.";
    case "released":
      return "The origin released this linked launch before storing an inline reply. The original reply is unavailable.";
    case "resolved":
      return "The origin recorded a linked launch result and its notice is pending.";
    case "delivered":
      return "The origin delivered the linked launch result notice.";
    case "suppressed":
      return "The origin suppressed the linked launch result notice.";
    case "intent":
    case "pending":
      if (isSending) return "The original linked launch call is in progress.";
      if (lastObserved !== undefined) return admissionNotice[lastObserved.status];
      return state === "intent"
        ? "The origin prepared this linked launch. Its outcome is unconfirmed."
        : "The linked launch is pending observation. Its outcome is unconfirmed.";
  }
};

export const replayLaunch = Effect.fn("OriginDelivery.replayLaunch")(function* (
  row: ObservationRow,
  observation: ReturnType<typeof intent>,
  isSending: boolean,
) {
  const { inlineReply, lastObserved } = observation;
  if (row.state === "released" && inlineReply !== undefined) {
    if (inlineReply.kind === "refusal")
      return yield* new OrchestratorMcpFailure({
        code: inlineReply.code,
        message: inlineReply.message,
        ...(inlineReply.remoteAdmission === undefined
          ? {}
          : { remoteAdmission: inlineReply.remoteAdmission }),
      });
    return Object.defineProperty({ ...inlineReply.result, replayed: true }, replayedAtOrigin, {
      value: true,
    });
  }
  const result =
    row.result_json === null
      ? undefined
      : yield* decodeLaunchResult(row.result_json).pipe(Effect.result);
  const message =
    result?._tag === "Failure"
      ? "The retained linked launch result is unreadable. The outcome is unconfirmed."
      : result?.success.reasonCode === "link_replaced"
        ? "The link was replaced before the launch outcome could be confirmed."
        : observationNotice(row.state, lastObserved, isSending);
  const detail =
    result?._tag === "Success"
      ? ` ${launchResultDetail(result.success)}${result.success.stages.creation === "confirmed" && result.success.threadId !== null ? ` Confirmed destination thread: ${result.success.threadId}.` : ""}`
      : "";
  return yield* new OrchestratorMcpFailure({
    code: "request_conflict",
    message: `${message}${detail} It was not sent again. Check this thread for a linked launch result notice or use t3_thread_links to find the destination. Do not launch a replacement.`,
    ...(lastObserved === undefined ? {} : { remoteAdmission: lastObserved }),
  });
});

export class OriginDelivery extends Context.Service<
  OriginDelivery,
  {
    readonly prepare: (input: {
      readonly environmentId: import("@t3tools/contracts/baseSchemas").EnvironmentId;
      readonly clientRequestId: string;
      readonly binding: ReturnBinding;
      readonly fingerprint: string;
      readonly limits?: import("../../peer/PeerMcpClient.ts").PeerCallLimits;
      readonly legacyWire?: boolean;
      readonly notifyOnCompletion?: boolean;
      readonly localKey?: { readonly caller: Caller; readonly clientRequestId: string };
    }) => Effect.Effect<
      ObservationRow & { readonly transmit: boolean },
      OrchestratorMcpFailure,
      import("effect/Scope").Scope
    >;
    /** Read-only: the origin row recorded under this observation key, if any. */
    readonly recorded: (
      key: string,
    ) => Effect.Effect<ObservationRow | undefined, OrchestratorMcpFailure>;
    readonly hasLaunchForCaller: (
      originThreadId: string,
      candidateRequestIds: ReadonlyArray<string>,
    ) => Effect.Effect<boolean, OrchestratorMcpFailure>;
    readonly assertUnfenced: (
      caller: Caller,
      clientRequestId: string,
    ) => Effect.Effect<void, OrchestratorMcpFailure>;
    readonly isSending: (key: string) => boolean;
    readonly pending: (
      key: string,
      phase: "held" | "sent_unknown",
      admission?: OrchestratorMcpFailure["remoteAdmission"],
    ) => Effect.Effect<void, OrchestratorMcpFailure>;
    readonly complete: (
      original: ObservationRow,
      reply: InlineReply,
    ) => Effect.Effect<void, OrchestratorMcpFailure>;
  }
>()("t3/jones/remoteAdmissionOrigin/OriginDelivery") {}
const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const peers = yield* OriginPeerBindings.OriginPeerBindings;
  const links = yield* PeerLinks.PeerLinks;
  const receipts = yield* Receipts.CommandReceiptStoreV2;
  const store = makeOriginStore(sql);
  const sending = new Map<string, symbol>();
  const signals = yield* Effect.serviceOption(Signals.OriginSignals);
  const changed = Option.isSome(signals) ? signals.value.changed : Effect.void;
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const assertUnfenced = (caller: Caller, clientRequestId: string) =>
    assertLocalLaunchUnfenced(caller, clientRequestId).pipe(
      Effect.provideService(Receipts.CommandReceiptStoreV2, receipts),
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  const prepare = Effect.fn("OriginDelivery.prepare")(
    function* (input: Parameters<OriginDelivery["Service"]["prepare"]>[0]) {
      const key = input.binding.rootObservationKey;
      if (!(yield* store.available)) return yield* originConflict();
      // A new run cannot replace an earlier return binding or send its launch again.
      const recorded = yield* store.get(key);
      if (recorded) return { ...recorded, transmit: false };
      // Old receivers do not expose the observation session identity. Their
      // rows reserve the wire key but are never used to read or acknowledge.
      const peer = input.legacyWire
        ? yield* links.currentGeneration(input.environmentId).pipe(
            Effect.map(
              Option.match({
                onNone: () => null,
                onSome: (generation) => ({
                  generation,
                  receiverSessionId: `legacy:${generation}`,
                  limits: OriginPeerBindings.protocolLimits,
                }),
              }),
            ),
          )
        : yield* peers.current(input.environmentId);
      if (!peer) return yield* originConflict();
      const sender = Symbol();
      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => {
          if (sending.get(key) !== sender) return Effect.void;
          sending.delete(key);
          return changed;
        }),
      );
      const timestamp = yield* now;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const old = yield* store.get(key);
          if (old) return { ...old, transmit: false };
          if (input.localKey !== undefined)
            yield* assertUnfenced(input.localKey.caller, input.localKey.clientRequestId);
          // Mark the live sender before the durable row becomes visible to the observer.
          sending.set(key, sender);
          const row = yield* store.prepareInTransaction({
            observation_key: key,
            peer_environment_id: input.environmentId,
            link_generation: peer.generation,
            session_id: peer.receiverSessionId,
            client_request_id: input.clientRequestId,
            receiver_namespace: `client:${peer.receiverSessionId}`,
            kind: "launch",
            root_observation_key: input.binding.rootObservationKey,
            predecessor_observation_key: null,
            admission_id: null,
            attempt_id: null,
            recovered_revision: null,
            return_binding_json: encodeReturnBinding(input.binding),
            intent_json: encodeIntent({
              phase: "prepared",
              fingerprint: input.fingerprint,
              registered: !input.legacyWire,
              acknowledged: false,
              ...(input.legacyWire ? { legacyWire: true } : {}),
              ...(input.notifyOnCompletion ? { notifyOnCompletion: true } : {}),
              limits: input.limits ?? peer.limits,
            }),
            result_json: null,
            state: "intent",
            created_at: timestamp,
            updated_at: timestamp,
            terminal_at: null,
          });
          return { ...row, transmit: true };
        }),
      );
    },
    Effect.mapError((error) => (isOrchestratorMcpFailure(error) ? error : originConflict())),
  );
  const pending = Effect.fn("OriginDelivery.pending")(
    function* (
      key: string,
      phase: "held" | "sent_unknown",
      admission?: OrchestratorMcpFailure["remoteAdmission"],
    ) {
      yield* sql.withTransaction(store.pending(key, phase, yield* now, admission));
      yield* changed;
    },
    Effect.mapError((error) => (isOrchestratorMcpFailure(error) ? error : originConflict())),
  );
  const complete = Effect.fn("OriginDelivery.complete")(
    function* (original: ObservationRow, reply: InlineReply) {
      yield* sql.withTransaction(store.completeLaunchInTransaction(original, reply, yield* now));
      yield* changed;
    },
    Effect.mapError(
      () =>
        // oxlint-disable-next-line t3code/require-error-cause -- legacy Jones error keeps its context in the message
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message:
            "The origin could not record the linked launch reply. The outcome is unconfirmed here. Retry the same key and request or check for the linked launch result notice.",
        }),
    ),
  );
  const recorded = Effect.fn("OriginDelivery.recorded")(
    function* (key: string) {
      if (!(yield* store.available)) return undefined;
      return yield* store.get(key);
    },
    Effect.mapError(() => originConflict()),
  );
  return OriginDelivery.of({
    prepare,
    recorded,
    hasLaunchForCaller: Effect.fn("OriginDelivery.hasLaunchForCaller")(
      (originThreadId: string, candidateRequestIds: ReadonlyArray<string>) =>
        store.hasLaunchForCaller(originThreadId, candidateRequestIds),
      Effect.mapError(() => originConflict()),
    ),
    assertUnfenced,
    pending,
    complete,
    isSending: (key) => sending.has(key),
  });
});
export const layer = Layer.effect(OriginDelivery, make).pipe(Layer.provide(Receipts.layer));
