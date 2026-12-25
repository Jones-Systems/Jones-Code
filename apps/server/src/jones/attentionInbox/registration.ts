import * as Layer from "effect/Layer";

import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as GuardHoldDelivery from "../destructiveGuardHold/GuardHoldDelivery.ts";
import * as GuardHoldService from "../destructiveGuardHold/GuardHoldService.ts";
import * as IngressProvenance from "../ingressProvenance/IngressProvenanceService.ts";
import * as AttentionInbox from "./AttentionInboxService.ts";

/** Everything this feature adds to the server runtime: provenance, holds and the inbox over them. */
export const layer = AttentionInbox.layer.pipe(
  Layer.provideMerge(GuardHoldService.layer.pipe(Layer.provide(GuardHoldDelivery.layer))),
  Layer.provideMerge(IngressProvenance.layer),
  // Layers memoize by reference, so this is the sink the runtime commits and publishes through.
  Layer.provide(RuntimeLayer.layerEventSink),
);
