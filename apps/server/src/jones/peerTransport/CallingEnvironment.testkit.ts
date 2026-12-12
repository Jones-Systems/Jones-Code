import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { descriptorOf } from "../../peer/PeerLinks.testkit.ts";

/** The environment a peer transport calls from: the name its link-label header carries. */
export const CALLER_LABEL = "Caller";

/** The calling environment for transport tests that mock its links. */
export const layerCallingEnvironment = Layer.mock(ServerEnvironment.ServerEnvironment)({
  getDescriptor: Effect.succeed(descriptorOf("peer-wire-caller", CALLER_LABEL)),
});
