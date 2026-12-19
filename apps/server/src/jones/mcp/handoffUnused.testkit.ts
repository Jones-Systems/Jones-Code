/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import * as Layer from "effect/Layer";

import * as HandoffImport from "../../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../../peer/handoff/ThreadHandoff.ts";

/**
 * Upstream removed `ThreadHandoff.testkit.ts` when its suites moved to real layers. Jones
 * composition tests that never move a thread still need the services the tools declare.
 */
export const layerUnused = Layer.merge(
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(HandoffImport.HandoffImport)({}),
);
