import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-waiting-gate-on-open-subscription");

describe("t3code/no-waiting-gate-on-open-subscription", () => {
  rule.invalid(
    "reports a waiting gate read straight from an open subscription",
    `
      const report = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
        label: "report",
        tag: "server.report",
      });
      export const loading = Atom.make((get) => get(report({ environmentId, input: {} })).waiting);
    `,
    (output) => {
      assert.match(output, /every delivered value stays `waiting`/);
    },
  );

  rule.invalid(
    "reports a waiting gate on a variable holding a subscription result",
    `
      const feed = Runtime.createEnvironmentSubscriptionAtomFamily(runtime, {
        label: "feed",
        subscribe: () => stream,
      });
      export function pending(registry, target) {
        const result = registry.get(feed(target));
        return result?.waiting === true;
      }
    `,
  );

  rule.invalid(
    "reports a subscription family declared as an object property",
    `
      export const atoms = {
        status: createEnvironmentRpcSubscriptionAtomFamily(runtime, { label: "s", tag: "t" }),
      };
      export const pending = (target) => useAtomValue(atoms.status(target)).waiting;
    `,
  );

  rule.valid(
    "allows waiting reads for a subscription that completes",
    `
      const clone = createEnvironmentSubscriptionAtomFamily(runtime, {
        label: "clone",
        subscribe: () => stream,
        completeWhen: (value) => value.done,
      });
      export const pending = (target) => registry.get(clone(target)).waiting;
    `,
  );

  rule.valid(
    "allows waiting reads when the options may carry completeWhen",
    `
      const family = createEnvironmentSubscriptionAtomFamily(runtime, { label, ...options });
      const other = createEnvironmentRpcSubscriptionAtomFamily(runtime, options);
      export const pending = (target) => [get(family(target)).waiting, get(other(target)).waiting];
    `,
  );

  rule.valid(
    "allows waiting reads on queries in a file that also subscribes",
    `
      const feed = createEnvironmentSubscriptionAtomFamily(runtime, { label: "feed", subscribe });
      const query = createEnvironmentRpcQueryAtomFamily(runtime, { label: "query", tag: "q" });
      export function refreshIfStale(registry, target) {
        const result = registry.get(query(target));
        if (result.waiting) registry.refresh(query(target));
        return registry.get(feed(target));
      }
    `,
  );

  rule.valid(
    "allows writing waiting on a result",
    `
      const feed = createEnvironmentSubscriptionAtomFamily(runtime, { label: "feed", subscribe });
      export const mark = (registry, target) => {
        const result = registry.get(feed(target));
        result.waiting = true;
      };
    `,
  );

  rule.valid(
    "accepts a suppression with a reason",
    `
      const feed = createEnvironmentSubscriptionAtomFamily(runtime, { label: "feed", subscribe });
      // oxlint-disable-next-line t3code/no-waiting-gate-on-open-subscription -- asserts the raw contract.
      export const pending = (target) => get(feed(target)).waiting;
    `,
  );
});
