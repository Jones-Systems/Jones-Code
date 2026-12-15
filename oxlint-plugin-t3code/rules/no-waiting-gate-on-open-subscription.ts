import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const RAW_FACTORIES = new Set([
  "createEnvironmentSubscriptionAtomFamily",
  "createEnvironmentRpcSubscriptionAtomFamily",
]);

const message =
  "This result comes from a subscription opened without `completeWhen`. Its stream never " +
  'completes, so every delivered value stays `waiting`. Gate on `_tag === "Initial"` or read a ' +
  "LiveSubscriptionState instead; suppress with a reason only when waiting is really meant.";

type Node = ESTree.Node;

const calleeName = (callee: unknown): Option.Option<string> =>
  Option.flatMap(unwrapExpression(callee), (expression) => {
    if (expression.type === "Identifier") return getPropertyName(expression);
    if (expression.type === "MemberExpression" && !expression.computed) {
      return getPropertyName(expression.property);
    }
    return Option.none();
  });

/** Only literal options prove an open subscription; spreads or variables may carry `completeWhen`. */
const opensWithoutCompletion = (node: Option.Option<Node>) => {
  if (Option.isNone(node) || node.value.type !== "CallExpression") return false;
  const name = calleeName(node.value.callee);
  if (Option.isNone(name) || !RAW_FACTORIES.has(name.value)) return false;
  const options = unwrapExpression(node.value.arguments[1]);
  if (Option.isNone(options) || options.value.type !== "ObjectExpression") return false;
  return options.value.properties.every(
    (property) =>
      property.type === "Property" &&
      Option.getOrUndefined(getPropertyName(property.key)) !== "completeWhen",
  );
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow `.waiting` reads on results of a never-completing environment subscription.",
    },
  },
  create(context) {
    // Names that hold an open subscription family: `const feed = create...(...)` or `{ feed: create...(...) }`.
    const families = new Set<string>();
    // Variables holding a value read from one: `const result = get(feed(target))`.
    const bindings: Array<{ readonly name: string; readonly init: unknown }> = [];
    const reads: Array<{ readonly node: ESTree.MemberExpression; readonly object: unknown }> = [];

    return {
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier") return;
        if (opensWithoutCompletion(unwrapExpression(node.init))) families.add(node.id.name);
        else bindings.push({ name: node.id.name, init: node.init });
      },
      Property(node) {
        const name = getPropertyName(node.key);
        if (Option.isSome(name) && opensWithoutCompletion(unwrapExpression(node.value))) {
          families.add(name.value);
        }
      },
      MemberExpression(node) {
        if (node.computed || Option.getOrUndefined(getPropertyName(node.property)) !== "waiting")
          return;
        const parent = node.parent;
        if (parent.type === "AssignmentExpression" && parent.left === node) return;
        reads.push({ node, object: node.object });
      },
      "Program:exit"() {
        if (families.size === 0) return;
        const isFamilyCall = (node: Option.Option<Node>) =>
          Option.isSome(node) &&
          node.value.type === "CallExpression" &&
          Option.exists(calleeName(node.value.callee), (name) => families.has(name));
        // `get(feed(target))`, `registry.get(feed(target))` or `useAtomValue(feed(target))`.
        const readsFamily = (expression: unknown) =>
          Option.exists(
            unwrapExpression(expression),
            (node) =>
              node.type === "CallExpression" &&
              node.arguments.some((argument) => isFamilyCall(unwrapExpression(argument))),
          );
        const results = new Set(
          bindings.filter(({ init }) => readsFamily(init)).map(({ name }) => name),
        );
        for (const { node, object } of reads) {
          const target = unwrapExpression(object);
          if (
            readsFamily(object) ||
            (Option.isSome(target) &&
              target.value.type === "Identifier" &&
              results.has(target.value.name))
          ) {
            context.report({ node, message });
          }
        }
      },
    };
  },
});
