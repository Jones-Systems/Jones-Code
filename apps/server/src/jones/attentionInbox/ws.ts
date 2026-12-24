import {
  AttentionInboxError,
  type AttentionInboxEvent,
  type AttentionInboxInput,
  type AttentionInboxItemKind,
  type AttentionInboxSnapshot,
  type GuardHoldListInput,
} from "@t3tools/contracts/jones/attentionInbox";
import {
  DestructiveGuardHoldError,
  type DestructiveGuardHoldResolution,
} from "@t3tools/contracts/jones/destructiveGuardHold";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { GuardHoldService } from "../destructiveGuardHold/GuardHoldService.ts";
import {
  type IngressSessionIdentity,
  classifyIngressSession,
} from "../ingressProvenance/principal.ts";
import { AttentionInbox } from "./AttentionInboxService.ts";

/** Kinds added after the first release, which a client must say it can decode. */
const NEGOTIATED_KINDS: ReadonlySet<AttentionInboxItemKind> = new Set(["start_failure"]);

const accepting = (input: AttentionInboxInput) => {
  const shows = (kind: AttentionInboxItemKind) =>
    !NEGOTIATED_KINDS.has(kind) || input.accepts?.includes(kind) === true;
  const snapshot = (full: AttentionInboxSnapshot): AttentionInboxSnapshot => ({
    ...full,
    items: full.items.filter((item) => shows(item.kind)),
  });
  const event = (sent: AttentionInboxEvent): ReadonlyArray<AttentionInboxEvent> => {
    if (sent.type === "snapshot") return [{ ...sent, snapshot: snapshot(sent.snapshot) }];
    return shows(sent.type === "upsert" ? sent.item.kind : sent.key.kind) ? [sent] : [];
  };
  return { snapshot, event };
};

/**
 * The session's credential decides who may answer a hold; the RPC scope check has already run.
 * Reduced server fixtures can use the same RPC group without these services.
 */
export const attentionInboxRpcHandlers = Effect.fn("attentionInboxRpcHandlers")(function* (
  session: IngressSessionIdentity,
) {
  const inbox = Option.getOrUndefined(yield* Effect.serviceOption(AttentionInbox));
  const holds = Option.getOrUndefined(yield* Effect.serviceOption(GuardHoldService));
  const environment = Option.getOrUndefined(
    yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment),
  );
  const principal = classifyIngressSession(session);
  const inboxUnavailable = Effect.fail(new AttentionInboxError({ code: "storage_unavailable" }));
  const holdUnavailable = Effect.fail(
    new DestructiveGuardHoldError({ code: "storage_unavailable" }),
  );
  return {
    "attentionInbox.list": (input: AttentionInboxInput) =>
      inbox?.snapshot.pipe(Effect.map(accepting(input).snapshot)) ?? inboxUnavailable,
    "attentionInbox.subscribe": (input: AttentionInboxInput) =>
      inbox?.events.pipe(Stream.map(accepting(input).event), Stream.flattenIterable) ??
      Stream.fromEffect(inboxUnavailable),
    "guardHold.list": (input: GuardHoldListInput) =>
      holds === undefined || environment === undefined
        ? holdUnavailable
        : Effect.all({
            environmentId: environment.getEnvironmentId,
            holds: holds.list(input),
          }),
    "guardHold.resolve": (input: DestructiveGuardHoldResolution) =>
      holds?.resolve(principal, input) ?? holdUnavailable,
  };
});
