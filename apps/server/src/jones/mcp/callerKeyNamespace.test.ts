import { assert, describe, it } from "@effect/vitest";
import { ThreadId, CommandId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  callerKeyNamespace,
  callerKeyScope,
  legacyLaunchKeyNamespaces,
} from "./callerKeyNamespace.ts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import { findLegacyDelegateCommandId } from "./delegateTaskKey.ts";

const threadId = ThreadId.make("thread:caller");
const thread = (providerSessionId: string, subagent?: boolean) => ({
  threadId,
  providerSessionId,
  providerInstanceId: ProviderInstanceId.make("codex"),
  ...(subagent === undefined ? {} : { subagent }),
});

it("uses the thread namespace for a session-issued thread scope", () => {
  for (const credential of ["credential-1", "credential-2"])
    assert.equal(
      callerKeyNamespace({
        registryIssued: true,
        requestNamespace: credential,
        thread: thread(credential),
      }),
      "thread:thread:caller",
    );
});

// U1: the subagent flag is a property of the thread, so it cannot split one thread's keys.
it("keys a thread under one namespace whatever its subagent flag", () => {
  for (const [credential, subagent] of [
    ["credential-3", false],
    ["credential-4", true],
  ] as const) {
    const scope = {
      registryIssued: true as const,
      requestNamespace: credential,
      thread: thread(credential, subagent),
    };
    assert.equal(callerKeyNamespace(scope), "thread:thread:caller");
    assert.deepEqual(legacyLaunchKeyNamespaces(scope), ["thread:thread:caller:subagent"]);
    assert.equal(callerKeyScope(scope).requestNamespace, "thread:thread:caller");
    assert.equal(callerKeyScope(scope).thread, scope.thread);
  }
});

it("keeps persisted credentials in their original namespace regardless of timestamp", () => {
  const persisted = (issuedAt: number) => ({
    issuedAt,
    requestNamespace: "credential-5",
    thread: thread("credential-5"),
  });
  const now = 1_796_000_000_000;
  assert.equal(callerKeyNamespace(persisted(now)), "credential-5");
  assert.deepEqual(legacyLaunchKeyNamespaces(persisted(now)), []);
  assert.equal(callerKeyNamespace(persisted(0)), "credential-5");
  assert.deepEqual(legacyLaunchKeyNamespaces(persisted(0)), []);
});

it("keeps the request namespace for synthetic, replayed and client scopes", () => {
  const cases = [
    // A client session has no thread.
    { issuedAt: 1, requestNamespace: "client:session", thread: undefined },
    // Handoff and remote-task scopes are synthetic and carry issuedAt 0.
    {
      issuedAt: 0,
      requestNamespace: `handoff:${threadId}`,
      thread: thread(`handoff:${threadId}`),
    },
    {
      issuedAt: 0,
      requestNamespace: `remote-task:${threadId}`,
      thread: thread("remote-task:child"),
    },
    // A persisted intent scope replays with issuedAt 0, even though it was session-issued.
    { issuedAt: 0, requestNamespace: "credential-1", thread: thread("credential-1") },
    // A namespace that is not the credential is already stable.
    { issuedAt: 1, requestNamespace: "admission-retry:record", thread: thread("credential-1") },
  ];
  for (const scope of cases) {
    assert.equal(callerKeyNamespace(scope), scope.requestNamespace);
    assert.deepEqual(legacyLaunchKeyNamespaces(scope), []);
    assert.equal(callerKeyScope(scope).requestNamespace, scope.requestNamespace);
  }
});

describe("legacy delegate task key lookup", () => {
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
      startedAt:
        input.startedAt === null ? null : DateTime.makeUnsafe(input.startedAt ?? 1_000_000),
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
});
