import * as Layer from "effect/Layer";

import * as GuardHoldDelivery from "../destructiveGuardHold/GuardHoldDelivery.ts";
import * as GuardHoldService from "../destructiveGuardHold/GuardHoldService.ts";
import * as IngressProvenance from "../ingressProvenance/IngressProvenanceService.ts";
import * as AttentionInbox from "./AttentionInboxService.ts";

/** Everything this feature adds to the server runtime: provenance, holds and the inbox over them. */
export const layer = AttentionInbox.layer.pipe(
  Layer.provideMerge(GuardHoldService.layer.pipe(Layer.provide(GuardHoldDelivery.layer))),
  Layer.provideMerge(IngressProvenance.layer),
);
