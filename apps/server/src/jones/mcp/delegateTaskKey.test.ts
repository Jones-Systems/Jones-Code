import { assert, it } from "@effect/vitest";
import { CommandId, type OrchestrationV2Subagent, ThreadId } from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import { findLegacyDelegateCommandId } from "./delegateTaskKey.ts";

const parent = ThreadId.make("thread:parent");
const other = ThreadId.make("thread:other");
const commandId = (namespace: string, key: string, operation = "delegate-task") =>
  CommandId.make(
    `command:mcp:${encodeURIComponent(namespace)}:${operation}:${encodeURIComponent(key)}`,
  );
const task = (input: {
  readonly commandId: CommandId;
  readonly threadId?: ThreadId;
  readonly startedAt?: number | null;
  readonly origin?: OrchestrationV2Subagent["origin"];
}) =>
  ({
    id: derive.delegatedTaskNode({ commandId: input.commandId }),
    threadId: input.threadId ?? parent,
    origin: input.origin ?? "app_owned",
    startedAt: input.startedAt === null ? null : DateTime.makeUnsafe(input.startedAt ?? 1_000_000),
  }) as OrchestrationV2Subagent;

it("finds the parent's task whose command carries the key under any namespace", () => {
  const legacy = commandId("credential-1", "same key/1");
  assert.equal(
    findLegacyDelegateCommandId(
      [task({ commandId: commandId("credential-1", "other") }), task({ commandId: legacy })],
      parent,
      "same key/1",
    ),
    legacy,
  );
});

// D3: a key belongs to its parent; another parent's task never matches.
it("D3: ignores another parent's task with the same key", () => {
  assert.isUndefined(
    findLegacyDelegateCommandId(
      [task({ commandId: commandId("credential-1", "k"), threadId: other })],
      parent,
      "k",
    ),
  );
});

// D4: if one key created two tasks under different credentials, the first one is the original.
it("D4: the earliest of two legacy tasks with one key wins", () => {
  const earlier = commandId("credential-1", "k");
  const later = commandId("credential-2", "k");
  const subagents = [
    task({ commandId: later, startedAt: 2_000_000 }),
    task({ commandId: earlier, startedAt: 1_000_000 }),
  ];
  assert.equal(findLegacyDelegateCommandId(subagents, parent, "k"), earlier);
  assert.equal(findLegacyDelegateCommandId(subagents.toReversed(), parent, "k"), earlier);
});

it("ignores provider-native tasks, other operations and ids that are not derived", () => {
  assert.isUndefined(
    findLegacyDelegateCommandId(
      [
        task({ commandId: commandId("credential-1", "k"), origin: "provider_native" }),
        task({ commandId: commandId("credential-1", "k", "remote-delegate") }),
        { ...task({ commandId: commandId("credential-1", "k") }), id: "node:delegated-task:%" },
      ] as ReadonlyArray<OrchestrationV2Subagent>,
      parent,
      "k",
    ),
  );
});
