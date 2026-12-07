import {
  ExternalRequestError,
  type ExternalRequestArmInput,
  type ExternalRequestDecideInput,
  type ExternalRequestLinkCreate,
  type ExternalRequestListInput,
  type ExternalRequestSetRouteInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { classifyIngressSession } from "../ingressProvenance/principal.ts";
import { ExternalRequestService } from "./ExternalRequestService.ts";

export const externalRequestRpcHandlers = Effect.fnUntraced(function* (
  session: AuthenticatedSession,
) {
  const service = Option.getOrUndefined(yield* Effect.serviceOption(ExternalRequestService));
  const actor = { sessionId: session.sessionId, principal: classifyIngressSession(session) };
  const unavailable = Effect.fail(new ExternalRequestError({ code: "storage_unavailable" }));
  return {
    "externalRequests.list": (input: ExternalRequestListInput) =>
      service?.list(actor, input) ?? unavailable,
    "externalRequests.get": ({ requestId }: { readonly requestId: string }) =>
      service?.get(actor, requestId) ?? unavailable,
    "externalRequests.subscribe": (input: ExternalRequestListInput) =>
      service?.subscribe(actor, input) ?? Stream.fromEffect(unavailable),
    "externalRequests.setRoute": (input: ExternalRequestSetRouteInput) =>
      service?.setRoute(actor, input) ?? unavailable,
    "externalRequests.arm": (input: ExternalRequestArmInput) =>
      service?.arm(actor, input) ?? unavailable,
    "externalRequests.decide": (input: ExternalRequestDecideInput) =>
      service?.decide(actor, input) ?? unavailable,
    "externalRequests.links.list": () => service?.listLinks(actor) ?? unavailable,
    "externalRequests.links.create": (input: ExternalRequestLinkCreate) =>
      service?.createLink(actor, input) ?? unavailable,
    "externalRequests.links.revoke": ({ linkId }: { readonly linkId: string }) =>
      service?.revokeLink(actor, linkId) ?? unavailable,
  };
});
