// Jones-owned: what the Worker initializer reads from its (deploy-time bound) Config.
// Reading a Config key during initialization makes Alchemy bind it to the Worker, so these
// are the only deployment inputs the Worker bundle can see.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { workerMode } from "./deploymentProfile.ts";
import { makeWriterPolicy, workflowRefsKey } from "./writerPolicy.ts";

export { axiomEnabled } from "./deploymentProfile.ts";

/** The pinned writer policy in a Jones deployment; `undefined` leaves upstream behavior untouched. */
export const writerPolicy = Effect.gen(function* () {
  if ((yield* workerMode) !== "jones") return undefined;
  // The deployment already validated this list, so a malformed one here is a defect.
  return makeWriterPolicy(yield* Config.String(workflowRefsKey));
});
