import { describe, expect, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { SettleThreadInput } from "../operations/commands.ts";
import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStore,
} from "../platform/threadTriageOutboxStore.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { EMPTY_SHELL_STATE, EnvironmentShells } from "./environmentShells.ts";
import { isReplayableTriage, makeThreadTriageOutbox } from "./threadTriageOutbox.ts";

const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const now = DateTime.makeUnsafe("2026-09-12T10:00:00.000Z");
const providerInstanceId = ProviderInstanceId.make("codex");
const snapshot: OrchestrationV2ShellSnapshot = {
  snapshotSequence: 1,
  schemaVersion: 2,
  archivedThreads: [],
  projects: [],
  threads: [
    {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Thread",
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      activeProviderThreadId: null,
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      providerInstanceHistory: [],
      latestVisibleMessage: null,
      itemCount: 0,
      visibleItemCount: 0,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      pullRequests: [],
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
    },
  ],
};

describe("offline Settle", () => {
  it.effect("queues only a settle that needs neither an exact receipt nor a guard", () =>
    Effect.gen(function* () {
      let stored: string | null = null;
      const store = makeThreadTriageOutboxStore((next) =>
        Effect.sync(() => {
          stored = next(stored) ?? stored;
        }),
      );
      const outbox = yield* makeThreadTriageOutbox({
        shells: EnvironmentShells.of({
          changes: () =>
            Stream.make({
              ...EMPTY_SHELL_STATE,
              snapshot: Option.some(snapshot),
              status: "cached" as const,
            }),
        }),
        runInLane: (_thread, effect) => effect,
        send: () => Effect.die("Offline changes cannot be replayed"),
        readFamily: () => Effect.die("No trimmed shell"),
      }).pipe(
        Effect.provide(
          Layer.merge(
            Layer.succeed(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size)),
            ),
            Layer.succeed(ThreadTriageOutboxStore, store),
          ),
        ),
      );
      const unavailable = new EnvironmentRpcUnavailableError({
        environmentId,
        message: "Test environment is offline.",
      });
      const thread = { environmentId, threadId };
      const action = { type: "settle" } as const;
      const settle = (input: SettleThreadInput) =>
        outbox.queueWhenOffline(
          thread,
          action,
          Effect.fail(unavailable),
          isReplayableTriage(action, input),
        );
      const exact = { threadId, commandId: CommandId.make("exact-settle") };
      const guard = {
        policy: "preserve_pending_work",
        expectedUpdatedAt: "2026-09-12T10:00:00.000Z",
      } as const;
      for (const input of [exact, { threadId, guard }]) {
        expect(yield* Effect.flip(settle(input))).toBe(unavailable);
      }
      expect(yield* store.update((entries) => entries)).toEqual([]);
      yield* settle({ threadId });
      expect(yield* store.update((entries) => entries)).toMatchObject([
        { threadId, action: { type: "settle" } },
      ]);
    }),
  );

  it.effect("keeps the other queued changes when one cannot be read", () =>
    Effect.gen(function* () {
      const queued = (id: string, action: { readonly type: string }) => ({
        environmentId,
        threadId: id,
        commandId: `command-${id}`,
        action,
        queuedAt: "2026-09-12T10:00:00.000Z",
        seen: "[]",
      });
      let stored: string | null = JSON.stringify({
        entries: [
          queued("first", { type: "settle" }),
          queued("newer-client", { type: "an action this client does not know" }),
          queued("last", { type: "settle" }),
        ],
      });
      const store = makeThreadTriageOutboxStore((next) =>
        Effect.sync(() => {
          stored = next(stored) ?? stored;
        }),
      );
      const ids = (entries: ReadonlyArray<{ readonly threadId: string }>) =>
        entries.map((entry) => entry.threadId);
      expect(ids(yield* store.update((entries) => entries))).toEqual(["first", "last"]);
      yield* store.update((entries) => entries.slice(1));
      expect(ids(yield* store.update((entries) => entries))).toEqual(["last"]);
    }),
  );
});
