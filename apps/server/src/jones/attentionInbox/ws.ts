import {
  AttentionInboxError,
  type AttentionInboxInput,
  DestructiveGuardHoldError,
  type DestructiveGuardHoldResolution,
  type GuardHoldListInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { mayReadExternalRequests } from "../externalRequests/ExternalRequestService.ts";
import { GuardHoldService } from "../destructiveGuardHold/GuardHoldService.ts";
import {
  type IngressSessionIdentity,
  classifyIngressSession,
} from "../ingressProvenance/principal.ts";
import { AttentionInbox } from "./AttentionInboxService.ts";

/**
 * The session's credential decides who may answer a hold; the RPC scope check has already run.
 * Reduced server fixtures can use the same RPC group without these services.
 */
export const attentionInboxRpcHandlers = Effect.fn("attentionInboxRpcHandlers")(function* (
  session: IngressSessionIdentity & { readonly sessionId?: string },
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
  const view = (input?: AttentionInboxInput) =>
    input?.acceptKinds?.includes("external_request") &&
    session.sessionId !== undefined &&
    mayReadExternalRequests(principal)
      ? (inbox?.withExternalRequests?.({ sessionId: session.sessionId, principal }) ?? inbox)
      : inbox;
  return {
    "attentionInbox.list": (input?: AttentionInboxInput) =>
      view(input)?.snapshot ?? inboxUnavailable,
    "attentionInbox.subscribe": (input?: AttentionInboxInput) =>
      view(input)?.events ?? Stream.fromEffect(inboxUnavailable),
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
