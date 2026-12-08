import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName } from "../utils.ts";

const RAW_FACTORIES = new Set([
  "createEnvironmentSubscriptionAtomFamily",
  "createEnvironmentRpcSubscriptionAtomFamily",
]);
const JONES_PATH = /(?:^|[\\/])jones[\\/]/u;
// The adapter wraps the raw factories, and its contract test compares the two.
const ADAPTER_PATH =
  /(?:^|[\\/])packages[\\/]client-runtime[\\/]src[\\/]jones[\\/]liveSubscription(?:\.test)?\.ts$/u;

const message = (name: string) =>
  `${name} reports an open stream's values as still \`waiting\`. Jones code uses ` +
  `createLive${name.slice("create".length)} from @t3tools/client-runtime/jones/live-subscription, ` +
  "whose state has no waiting field.";

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require Jones code to open environment subscriptions through the live-subscription adapter.",
    },
  },
  create(context) {
    if (!JONES_PATH.test(context.filename) || ADAPTER_PATH.test(context.filename)) return {};
    const reportName = (node: ESTree.Node, name: unknown) => {
      const resolved = getPropertyName(name);
      if (Option.isSome(resolved) && RAW_FACTORIES.has(resolved.value)) {
        context.report({ node, message: message(resolved.value) });
      }
    };
    return {
      ImportSpecifier(node) {
        if (node.importKind === "type") return;
        reportName(node, node.imported);
      },
      ExportSpecifier(node) {
        if (node.exportKind === "type") return;
        reportName(node, node.local);
      },
      MemberExpression(node) {
        if (!node.computed) reportName(node, node.property);
      },
    };
  },
});
