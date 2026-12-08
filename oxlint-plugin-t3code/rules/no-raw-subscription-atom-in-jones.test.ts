import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const RULE = "t3code/no-raw-subscription-atom-in-jones";
const jones = createOxlintRuleHarness(RULE, { filename: "apps/web/src/jones/feature/slot.ts" });
const upstream = createOxlintRuleHarness(RULE, { filename: "apps/web/src/state/slot.ts" });
const adapter = createOxlintRuleHarness(RULE, {
  filename: "packages/client-runtime/src/jones/liveSubscription.ts",
});

describe(RULE, () => {
  jones.valid(
    "allows the live adapter and other runtime helpers in Jones code",
    `
      import { createLiveEnvironmentRpcSubscriptionAtomFamily } from "@t3tools/client-runtime/jones/live-subscription";
      import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
      export const used = [createLiveEnvironmentRpcSubscriptionAtomFamily, createEnvironmentRpcCommand];
    `,
  );

  jones.invalid(
    "reports importing the raw RPC subscription factory in Jones code",
    `
      import { createEnvironmentRpcSubscriptionAtomFamily } from "@t3tools/client-runtime/state/runtime";
      export const subscribe = createEnvironmentRpcSubscriptionAtomFamily;
    `,
    (output) => {
      assert.match(output, /createLiveEnvironmentRpcSubscriptionAtomFamily/);
    },
  );

  jones.invalid(
    "reports the raw factory reached through a namespace",
    `
      import * as Runtime from "../state/runtime.ts";
      export const subscribe = Runtime.createEnvironmentSubscriptionAtomFamily;
    `,
  );

  jones.invalid(
    "reports re-exporting a raw factory",
    `
      export { createEnvironmentSubscriptionAtomFamily } from "../state/runtime.ts";
    `,
  );

  upstream.valid(
    "leaves upstream modules alone",
    `
      import { createEnvironmentRpcSubscriptionAtomFamily } from "./runtime";
      export const subscribe = createEnvironmentRpcSubscriptionAtomFamily;
    `,
  );

  adapter.valid(
    "lets the adapter wrap the raw factories",
    `
      import {
        createEnvironmentRpcSubscriptionAtomFamily,
        createEnvironmentSubscriptionAtomFamily,
      } from "../state/runtime.ts";
      export const raw = [createEnvironmentRpcSubscriptionAtomFamily, createEnvironmentSubscriptionAtomFamily];
    `,
  );
});
