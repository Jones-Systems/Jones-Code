/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type DestructiveGuardHold,
  type DestructiveGuardHoldResolution,
  type DestructiveGuardProposal,
  DestructiveGuardHoldError,
} from "@t3tools/contracts/jones/destructiveGuardHold";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderContinuationRequests } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { handlers, toolkit } from "./tools.ts";
import { pendingGuardHolds } from "./threadState.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import migration from "../persistence/Migrations/186_JonesIngressProvenanceGuardHolds.ts";
import {
  AGENT_INGRESS_PRINCIPAL,
  type IngressPrincipal,
  classifyIngressSession,
} from "../ingressProvenance/principal.ts";
import { guardEffectDigest } from "./digest.ts";
import { GuardHoldDelivery, GuardHoldDeliveryError } from "./GuardHoldDelivery.ts";
import { GuardHoldService, layer, layerWithoutSweep } from "./GuardHoldService.ts";

const threadId = ThreadId.make("thread-1");
const otherThreadId = ThreadId.make("thread-2");
const startedAt = Date.parse("2026-12-06T12:00:00.000Z");
const origin = { channel: "voice_wake", originLabel: "Voice · MacBook", isVoice: true } as const;

const owner: IngressPrincipal = classifyIngressSession({
  subject: "desktop-bootstrap",
  method: "bootstrap",
  scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
});

const proposal = (patch: Partial<DestructiveGuardProposal> = {}): DestructiveGuardProposal => ({
  clientRequestId: "request-1",
  items: [
    {
      itemId: "merged",
      effect: { action: "remove_worktrees", branches: ["feat-a", "feat-b"] },
      title: "Remove 2 merged worktrees",
      shortExplanation: "Merged and pushed.",
      reversibility: "recoverable",
      members: [
        { memberId: "w1", effect: { path: "/work/feat-a" }, label: "feat-a" },
        { memberId: "w2", effect: { path: "/work/feat-b" }, label: "feat-b" },
      ],
    },
    {
      itemId: "unpushed",
      effect: { action: "remove_worktree", branch: "feat-c" },
      title: "Remove feat-c",
      shortExplanation: "It has commits that exist nowhere else.",
      reversibility: "irreversible",
      riskLabel: "Unpushed",
    },
  ],
  ...patch,
});

interface Delivered {
  readonly text: string;
  readonly holdId: string;
  readonly status: DestructiveGuardHold["status"];
}

const fixture = Effect.gen(function* () {
  const delivered = yield* Ref.make<ReadonlyArray<Delivered>>([]);
  const failing = yield* Ref.make(false);
  const delivery = Layer.succeed(GuardHoldDelivery, {
    deliver: ({ hold, text }) =>
      Effect.gen(function* () {
        if (yield* Ref.get(failing))
          return yield* new GuardHoldDeliveryError({ cause: "thread unavailable" });
        yield* Ref.update(delivered, (all) => [
          ...all,
          { text, holdId: hold.holdId, status: hold.status },
        ]);
      }),
  });
  return { delivered, failing, delivery };
});

const environment = Layer.mock(ServerEnvironment.ServerEnvironment)({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
});
const memory = NodeSqliteClient.layer({ filename: ":memory:" });

const run = <A, E>(
  body: (
    deps: Effect.Success<typeof fixture>,
    service: GuardHoldService["Service"],
  ) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const deps = yield* fixture;
    yield* TestClock.setTime(startedAt);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* migration;
    const service = yield* GuardHoldService.pipe(
      Effect.provide(
        layerWithoutSweep.pipe(
          Layer.provide(deps.delivery),
          Layer.provide(environment),
          Layer.provide(SecureRandom.layerWebCrypto),
        ),
      ),
    );
    return yield* body(deps, service);
  }).pipe(Effect.provide(memory));

const answer = (
  hold: DestructiveGuardHold,
  patch: Partial<DestructiveGuardHoldResolution> = {},
): DestructiveGuardHoldResolution => ({
  holdId: hold.holdId,
  revision: hold.revision,
  approvedItemIds: ["merged"],
  approvedMemberIdsByItem: { merged: ["w1"] },
  skippedItemIds: ["unpushed"],
  note: "Keep feat-c until I push it.",
  ...patch,
});

const failureCode = <A>(exit: Exit.Exit<A, DestructiveGuardHoldError>) => {
  assert.isTrue(Exit.isFailure(exit));
  if (!Exit.isFailure(exit)) return undefined;
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  return error?._tag === "Fail" ? error.error.code : undefined;
};

describe("GuardHoldService.create", () => {
  it.effect("stores a pending hold with server-computed digests and returns a receipt", () =>
    run((_, service) =>
      Effect.gen(function* () {
        const created = yield* service.create({ threadId, proposal: proposal(), origin });
        assert.isFalse(created.replayed);
        assert.strictEqual(created.hold.status, "pending");
        assert.strictEqual(created.hold.revision, 1);
        assert.strictEqual(created.hold.createdAt, "2026-12-06T12:00:00.000Z");
        assert.strictEqual(created.hold.expiresAt, "2026-12-06T13:00:00.000Z");
        const merged = created.hold.items[0];
        assert.strictEqual(
          merged?.effectDigest,
          guardEffectDigest({
            threadId,
            itemId: "merged",
            effect: { action: "remove_worktrees", branches: ["feat-a", "feat-b"] },
          }),
        );
        assert.strictEqual(
          merged?.members?.[0]?.effectDigest,
          guardEffectDigest({
            threadId,
            itemId: "merged",
            memberId: "w1",
            effect: { path: "/work/feat-a" },
          }),
        );
        assert.deepStrictEqual(
          created.receipt.items.map((item) => item.itemId),
          ["merged", "unpushed"],
        );
        assert.deepStrictEqual(
          created.receipt.items[0]?.members?.map((member) => member.memberId),
          ["w1", "w2"],
        );
      }),
    ),
  );

  it.effect("keeps a voice excerpt only for a voice origin", () =>
    run((_, service) =>
      Effect.gen(function* () {
        const voice = yield* service.create({
          threadId,
          proposal: proposal({ clientRequestId: "a" }),
          origin,
          transcriptExcerpt: "clean up the finished worktrees",
        });
        assert.strictEqual(voice.hold.transcriptExcerpt, "clean up the finished worktrees");
        const typed = yield* service.create({
          threadId,
          proposal: proposal({ clientRequestId: "b" }),
          origin: { channel: "interactive_ui", originLabel: "Manual", isVoice: false },
          transcriptExcerpt: "clean up the finished worktrees",
        });
        assert.notProperty(typed.hold, "transcriptExcerpt");
      }),
    ),
  );

  it.effect("reads the same hold back for a repeated request ID and refuses a changed one", () =>
    run((_, service) =>
      Effect.gen(function* () {
        const first = yield* service.create({ threadId, proposal: proposal(), origin });
        const again = yield* service.create({ threadId, proposal: proposal(), origin });
        assert.isTrue(again.replayed);
        assert.strictEqual(again.hold.holdId, first.hold.holdId);
        const changed = proposal({
          items: [
            { ...proposal().items[1]!, effect: { action: "remove_worktree", branch: "feat-z" } },
          ],
        });
        assert.strictEqual(
          failureCode(yield* Effect.exit(service.create({ threadId, proposal: changed, origin }))),
          "request_conflict",
        );
        // The same request ID on another thread is another request.
        const elsewhere = yield* service.create({
          threadId: otherThreadId,
          proposal: proposal(),
          origin,
        });
        assert.notStrictEqual(elsewhere.hold.holdId, first.hold.holdId);
      }),
    ),
  );

  it.effect("replays an expired receipt at the deadline even before the background sweep", () =>
    run(({ delivered }, service) =>
      Effect.gen(function* () {
        const input = { threadId, proposal: proposal({ ttlSeconds: 60 }), origin };
        const first = yield* service.create(input);
        yield* TestClock.adjust("60 seconds");
        assert.deepStrictEqual(yield* service.pendingIds(threadId), []);
        assert.deepStrictEqual(yield* service.listApprovals(threadId), { holds: [] });
        assert.deepStrictEqual(yield* service.listApprovals(threadId, []), { holds: [] });
        const expired = yield* service.listApprovals(threadId, ["expired"]);
        assert.deepStrictEqual(
          expired.holds.map((row) => row.status),
          ["expired"],
        );
        assert.lengthOf(yield* Ref.get(delivered), 0);
        const replay = yield* service.create(input);
        assert.isTrue(replay.replayed);
        assert.deepStrictEqual(replay.receipt, {
          ...first.receipt,
          revision: 2,
          status: "expired",
        });
        assert.lengthOf(yield* Ref.get(delivered), 1);
      }),
    ),
  );

  it.effect(
    "concurrent requests with the same ID create one receipt and reject a different digest",
    () =>
      run((_, service) =>
        Effect.gen(function* () {
          const create = (ttlSeconds: number) =>
            service.create({ threadId, proposal: proposal({ ttlSeconds }), origin });
          const pair = yield* Effect.all([create(60), create(60)], { concurrency: 2 });
          assert.deepStrictEqual(pair[0].receipt, pair[1].receipt);
          assert.notStrictEqual(pair[0].replayed, pair[1].replayed);
          assert.lengthOf(yield* service.list({ threadId }), 1);
          assert.strictEqual(failureCode(yield* Effect.exit(create(120))), "request_conflict");
        }),
      ),
  );

  it.effect("arbitrates simultaneous different proposals with the same request ID", () =>
    run((_, service) =>
      Effect.gen(function* () {
        const pair = yield* Effect.forEach(
          [60, 120],
          (ttlSeconds) =>
            Effect.exit(service.create({ threadId, proposal: proposal({ ttlSeconds }), origin })),
          { concurrency: 2 },
        );
        const winners = pair.filter(Exit.isSuccess);
        assert.lengthOf(winners, 1);
        assert.isFalse(winners[0]!.value.replayed);
        assert.strictEqual(failureCode(pair.find(Exit.isFailure)!), "request_conflict");
        assert.deepStrictEqual(yield* service.list({ threadId }), [winners[0]!.value.hold]);
      }),
    ),
  );

  it.effect("rejects repeated item IDs, repeated member IDs and empty member lists", () =>
    run((_, service) =>
      Effect.gen(function* () {
        const { clientRequestId: _omitted, ...base } = proposal();
        const [merged, unpushed] = base.items;
        const bad: ReadonlyArray<DestructiveGuardProposal> = [
          { items: [merged!, merged!] },
          { items: [{ ...merged!, members: [merged!.members![0]!, merged!.members![0]!] }] },
          { items: [{ ...merged!, members: [] }, unpushed!] },
        ];
        for (const candidate of bad)
          assert.strictEqual(
            failureCode(
              yield* Effect.exit(service.create({ threadId, proposal: candidate, origin })),
            ),
            "invalid_proposal",
          );
      }),
    ),
  );
});

describe("Guard hold visibility and cancellation", () => {
  it.effect("allows only one winner when cancellation and resolution race", () =>
    run((_, service) =>
      Effect.gen(function* () {
        const { hold } = yield* service.create({ threadId, proposal: proposal(), origin });
        const outcomes = yield* Effect.all(
          [
            Effect.exit(service.cancel(threadId, hold.holdId)),
            Effect.exit(service.resolve(owner, answer(hold))),
          ],
          { concurrency: 2 },
        );
        const winners = outcomes.filter(Exit.isSuccess);
        assert.lengthOf(winners, 1);
        assert.strictEqual(failureCode(outcomes.find(Exit.isFailure)!), "hold_not_pending");
        const terminal = yield* service.get(hold.holdId);
        assert.deepStrictEqual(terminal, winners[0]!.value);
        assert.strictEqual(terminal.revision, 2);
        assert.strictEqual(terminal.decision !== undefined, terminal.status === "resolved");
      }),
    ),
  );

  it.effect.each(["cancel", "resolve"] as const)(
    "expiry wins when %s waits for the SQLite writer past the deadline",
    (action) =>
      run(({ delivered }, service) =>
        Effect.gen(function* () {
          const { hold } = yield* service.create({
            threadId,
            proposal: proposal({ ttlSeconds: 1 }),
            origin,
          });
          const sql = yield* SqlClient.SqlClient;
          const begin = sql.withTransaction;
          // Advance at writer acquisition, after resolve's preliminary sweep.
          const acquireAfterDeadline: typeof sql.withTransaction = (body) =>
            TestClock.setTime(startedAt + 1000).pipe(Effect.andThen(begin(body)));
          const gate = vi.spyOn(sql, "withTransaction").mockImplementation(acquireAfterDeadline);
          try {
            const outcome = yield* Effect.exit(
              action === "cancel"
                ? service.cancel(threadId, hold.holdId)
                : service.resolve(owner, answer(hold)),
            );
            assert.strictEqual(failureCode(outcome), "hold_not_pending");
            assert.strictEqual((yield* service.get(hold.holdId)).status, "expired");
            assert.deepStrictEqual(
              (yield* Ref.get(delivered)).map(({ status }) => status),
              ["expired"],
            );
          } finally {
            gate.mockRestore();
          }
        }),
      ),
  );
  it.effect(
    "keeps other threads private and publishes one terminal cancellation without approval",
    () =>
      run(({ delivered }, service) =>
        Effect.gen(function* () {
          const { hold } = yield* service.create({ threadId, proposal: proposal(), origin });
          const state = yield* pendingGuardHolds.pipe(
            Effect.provideService(GuardHoldService, service),
          );
          assert.deepStrictEqual(yield* state(threadId), {
            pendingGuardHoldCount: 1,
            pendingGuardHoldIds: [hold.holdId],
          });
          assert.deepStrictEqual(yield* state(otherThreadId), {});
          assert.strictEqual(
            failureCode(yield* Effect.exit(service.cancel(otherThreadId, hold.holdId))),
            "hold_not_found",
          );
          const changes = yield* service.subscribeChanges;
          const cancelled = yield* service.cancel(threadId, hold.holdId);
          assert.strictEqual(cancelled.status, "cancelled");
          assert.strictEqual(cancelled.revision, 2);
          assert.isUndefined(cancelled.decision);
          assert.lengthOf(yield* changes.pipe(Stream.take(1), Stream.runCollect), 1);
          assert.deepStrictEqual(yield* state(threadId), {});
          assert.strictEqual(
            failureCode(yield* Effect.exit(service.cancel(threadId, hold.holdId))),
            "hold_not_pending",
          );
          assert.strictEqual(
            failureCode(yield* Effect.exit(service.resolve(owner, answer(hold)))),
            "hold_not_pending",
          );
          assert.deepStrictEqual(
            (yield* Ref.get(delivered)).map((item) => item.status),
            ["cancelled"],
          );
        }).pipe(Effect.scoped),
      ),
  );

  it.effect("never cancels an expired or already answered hold", () =>
    run((_, service) =>
      Effect.gen(function* () {
        const { hold } = yield* service.create({ threadId, proposal: proposal(), origin });
        const short = yield* service.create({
          threadId,
          proposal: proposal({ clientRequestId: "short", ttlSeconds: 1 }),
          origin,
        });
        yield* service.resolve(owner, answer(hold));
        yield* TestClock.adjust("1 second");
        for (const id of [hold.holdId, short.hold.holdId]) {
          assert.strictEqual(
            failureCode(yield* Effect.exit(service.cancel(threadId, id))),
            "hold_not_pending",
          );
        }
        const { holds } = yield* service.listApprovals(threadId, ["expired", "resolved"]);
        assert.deepStrictEqual(holds.map((row) => row.status).toSorted(), ["expired", "resolved"]);
        assert.deepStrictEqual(
          holds.find((row) => row.status === "resolved")?.decision,
          (yield* service.get(hold.holdId)).decision,
        );
      }),
    ),
  );

  it.effect(
    "limits the list and cancel tools to the calling thread and omits voice provenance",
    () =>
      run((_, service) =>
        Effect.gen(function* () {
          const { hold } = yield* service.create({
            threadId,
            proposal: proposal(),
            origin,
            transcriptExcerpt: "private voice excerpt",
          });
          const other = yield* service.create({
            threadId: otherThreadId,
            proposal: proposal(),
            origin,
          });
          const providerInstanceId = ProviderInstanceId.make("codex");
          const deps = Layer.mergeAll(
            Layer.succeed(GuardHoldService, service),
            Layer.succeed(McpInvocationContext, {
              environmentId: hold.environmentId,
              capabilities: new Set(["orchestration"] as const),
              issuedAt: 0,
              requestNamespace: "thread:thread-1",
              client: undefined,
              thread: { threadId, providerInstanceId, providerSessionId: "session" },
            }),
            Layer.mock(ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  deletedAt: null,
                  archivedAt: null,
                  providerInstanceId,
                  activeRunId: "run",
                } as OrchestrationV2ThreadShell),
            }),
            Layer.mock(ProviderContinuationRequests)({}),
          );
          yield* Effect.gen(function* () {
            const tools = yield* toolkit;
            const list = (input: { statuses?: ["cancelled"] }) =>
              tools.handle("t3_list_destructive_batch_approvals", input).pipe(
                Stream.unwrap,
                Stream.runCollect,
                Effect.map((items) => items.at(-1)!.result),
              );
            const cancel = (holdId: DestructiveGuardHold["holdId"]) =>
              tools.handle("t3_cancel_destructive_batch_approval", { holdId }).pipe(
                Stream.unwrap,
                Stream.runCollect,
                Effect.map((items) => items.at(-1)!),
              );
            assert.deepStrictEqual(yield* list({}), {
              holds: [
                {
                  holdId: hold.holdId,
                  revision: 1,
                  status: "pending",
                  clientRequestId: "request-1",
                  items: hold.items,
                  createdAt: hold.createdAt,
                  expiresAt: hold.expiresAt,
                },
              ],
            });
            assert.isTrue((yield* cancel(other.hold.holdId)).isFailure);
            assert.deepStrictEqual((yield* cancel(hold.holdId)).result, {
              holdId: hold.holdId,
              revision: 2,
              status: "cancelled",
            });
            assert.deepStrictEqual(yield* list({}), { holds: [] });
            assert.deepStrictEqual(
              yield* list({ statuses: ["cancelled"] }),
              yield* service.listApprovals(threadId, ["cancelled"]),
            );
            assert.strictEqual((yield* service.get(other.hold.holdId)).status, "pending");
          }).pipe(
            Effect.provide(
              McpToolAccess.HandlersLayer.layer(handlers).pipe(Layer.provideMerge(deps)),
            ),
          );
        }),
      ),
  );
});

describe("GuardHoldService.resolve", () => {
  it.effect("records a partial approval once and tells the thread with digests and the note", () =>
    run(({ delivered }, service) =>
      Effect.gen(function* () {
        const { hold, receipt } = yield* service.create({ threadId, proposal: proposal(), origin });
        const resolved = yield* service.resolve(owner, answer(hold));
        assert.strictEqual(resolved.status, "resolved");
        assert.deepStrictEqual(resolved.decision?.approvedMemberIdsByItem, { merged: ["w1"] });
        assert.deepStrictEqual(resolved.decision?.skippedItemIds, ["unpushed"]);
        const messages = yield* Ref.get(delivered);
        assert.lengthOf(messages, 1);
        const text = messages[0]!.text;
        assert.include(text, receipt.items[0]!.members![0]!.effectDigest);
        assert.notInclude(text, receipt.items[0]!.members![1]!.effectDigest);
        assert.include(text, "Note from M Jones: Keep feat-c until I push it.");
        assert.strictEqual(messages[0]!.status, "resolved");
      }),
    ),
  );

  it.effect("is single use: a second answer fails and nothing more is delivered", () =>
    run(({ delivered }, service) =>
      Effect.gen(function* () {
        const { hold } = yield* service.create({ threadId, proposal: proposal(), origin });
        yield* service.resolve(owner, answer(hold));
        const second = yield* Effect.exit(
          service.resolve(
            owner,
            answer(hold, {
              approvedItemIds: [],
              approvedMemberIdsByItem: {},
              skippedItemIds: ["merged", "unpushed"],
            }),
          ),
        );
        assert.strictEqual(failureCode(second), "hold_not_pending");
        assert.lengthOf(yield* Ref.get(delivered), 1);
        assert.strictEqual(
          (yield* service.get(hold.holdId)).decision?.approvedItemIds[0],
          "merged",
        );
      }),
    ),
  );

  it.effect("lets exactly one of two simultaneous answers win", () =>
    run(({ delivered }, service) =>
      Effect.gen(function* () {
        const { hold } = yield* service.create({ threadId, proposal: proposal(), origin });
        const exits = yield* Effect.forEach(
          [service.resolve(owner, answer(hold)), service.resolve(owner, answer(hold))],
          Effect.exit,
          { concurrency: 2 },
        );
        assert.strictEqual(exits.filter(Exit.isSuccess).length, 1);
        assert.lengthOf(yield* Ref.get(delivered), 1);
      }),
    ),
  );

  it.effect(
    "refuses an answer for a stale revision and an invalid one without ending the hold",
    () =>
      run((_, service) =>
        Effect.gen(function* () {
          const { hold } = yield* service.create({ threadId, proposal: proposal(), origin });
          assert.strictEqual(
            failureCode(yield* Effect.exit(service.resolve(owner, answer(hold, { revision: 7 })))),
            "stale_revision",
          );
          assert.strictEqual(
            failureCode(
              yield* Effect.exit(service.resolve(owner, answer(hold, { skippedItemIds: [] }))),
            ),
            "invalid_resolution",
          );
          assert.strictEqual((yield* service.get(hold.holdId)).status, "pending");
        }),
      ),
  );

  it.effect("fails with hold_not_found for an unknown hold", () =>
    run((_, service) =>
      Effect.gen(function* () {
        const { hold } = yield* service.create({ threadId, proposal: proposal(), origin });
        const exit = yield* Effect.exit(
          service.resolve(owner, answer(hold, { holdId: "hold-missing" as never })),
        );
        assert.strictEqual(failureCode(exit), "hold_not_found");
      }),
    ),
  );

  it.effect(
    "keeps the decision when the thread cannot be told, then delivers it once on sweep",
    () =>
      run(({ delivered, failing }, service) =>
        Effect.gen(function* () {
          const { hold } = yield* service.create({ threadId, proposal: proposal(), origin });
          yield* Ref.set(failing, true);
          const resolved = yield* service.resolve(owner, answer(hold));
          assert.strictEqual(resolved.status, "resolved");
          assert.lengthOf(yield* Ref.get(delivered), 0);
          yield* service.sweep;
          assert.lengthOf(yield* Ref.get(delivered), 0);
          yield* Ref.set(failing, false);
          yield* service.sweep;
          yield* service.sweep;
          assert.lengthOf(yield* Ref.get(delivered), 1);
        }),
      ),
  );
});

describe("GuardHoldService channel isolation", () => {
  const callers: ReadonlyArray<readonly [string, IngressPrincipal]> = [
    [
      "a voice credential",
      classifyIngressSession({
        subject: "voice-macbook",
        method: "bearer",
        scopes: [AuthOrchestrationOperateScope],
      }),
    ],
    [
      "a scheduled task",
      classifyIngressSession({
        subject: "scheduled-task-9",
        method: "bearer",
        scopes: [AuthOrchestrationOperateScope],
      }),
    ],
    ["an agent over MCP", AGENT_INGRESS_PRINCIPAL],
    [
      "an MCP client session",
      classifyIngressSession({
        subject: "mcp-client",
        method: "bearer",
        scopes: [AuthOrchestrationOperateScope],
      }),
    ],
    [
      "a linked environment",
      classifyIngressSession({
        subject: "mcp-approval:peer-1",
        method: "bearer",
        scopes: [AuthOrchestrationOperateScope],
      }),
    ],
    [
      "a CLI-issued session",
      classifyIngressSession({
        subject: "cli-issued-session",
        method: "bearer",
        scopes: [AuthOrchestrationOperateScope],
      }),
    ],
    [
      "an unrecognised credential",
      classifyIngressSession({
        subject: "something-new",
        method: "bearer",
        scopes: [AuthOrchestrationOperateScope],
      }),
    ],
    [
      "an interactive session without the operate scope",
      classifyIngressSession({
        subject: "desktop-bootstrap",
        method: "bootstrap",
        scopes: [AuthOrchestrationReadScope],
      }),
    ],
  ];

  it.effect.each(callers)(
    "refuses an answer from %s and leaves the hold pending",
    ([, principal]) =>
      run(({ delivered }, service) =>
        Effect.gen(function* () {
          const { hold } = yield* service.create({ threadId, proposal: proposal(), origin });
          const exit = yield* Effect.exit(service.resolve(principal, answer(hold)));
          assert.strictEqual(failureCode(exit), "resolver_not_permitted");
          assert.strictEqual((yield* service.get(hold.holdId)).status, "pending");
          assert.lengthOf(yield* Ref.get(delivered), 0);
        }),
      ),
  );
});

describe("GuardHoldService expiry", () => {
  it.effect(
    "fails closed: an expired hold cannot be answered and the thread hears nothing was approved",
    () =>
      run(({ delivered }, service) =>
        Effect.gen(function* () {
          const { hold } = yield* service.create({
            threadId,
            proposal: proposal({ ttlSeconds: 60 }),
            origin,
          });
          yield* TestClock.adjust("61 seconds");
          const exit = yield* Effect.exit(service.resolve(owner, answer(hold)));
          assert.strictEqual(failureCode(exit), "hold_not_pending");
          assert.strictEqual((yield* service.get(hold.holdId)).status, "expired");
          const messages = yield* Ref.get(delivered);
          assert.lengthOf(messages, 1);
          assert.include(messages[0]!.text, "nothing was approved");
        }),
      ),
  );

  it.effect("lists only live pending holds by default and the ended ones on request", () =>
    run((_, service) =>
      Effect.gen(function* () {
        const short = yield* service.create({
          threadId,
          proposal: proposal({ clientRequestId: "short", ttlSeconds: 60 }),
          origin,
        });
        const long = yield* service.create({
          threadId,
          proposal: proposal({ clientRequestId: "long", ttlSeconds: 3600 }),
          origin,
        });
        assert.lengthOf(yield* service.list({}), 2);
        yield* TestClock.adjust("2 minutes");
        const pending = yield* service.list({});
        assert.deepStrictEqual(
          pending.map((hold) => hold.holdId),
          [long.hold.holdId],
        );
        const expired = yield* service.list({ statuses: ["expired"] });
        assert.deepStrictEqual(
          expired.map((hold) => hold.holdId),
          [short.hold.holdId],
        );
        const byThread = yield* service.list({ threadId: otherThreadId });
        assert.lengthOf(byThread, 0);
      }),
    ),
  );

  it.effect("does not write when listing holds with nothing expired or undelivered", () =>
    run((_, service) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const totalChanges = sql<{ readonly changes: number }>`
          SELECT total_changes() AS changes
        `.pipe(Effect.map((rows) => rows[0]?.changes ?? -1));
        const before = yield* totalChanges;
        assert.deepStrictEqual(yield* service.list({}), []);
        assert.strictEqual(yield* totalChanges, before);

        yield* service.create({
          threadId,
          proposal: proposal({ clientRequestId: "live", ttlSeconds: 3600 }),
          origin,
        });
        const afterCreate = yield* totalChanges;
        assert.lengthOf(yield* service.list({}), 1);
        assert.strictEqual(yield* totalChanges, afterCreate);
      }),
    ),
  );
});

describe("GuardHoldService background sweep", () => {
  it.effect("delivers on a later sweep after one inherits an interrupt, until shutdown", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startedAt);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* migration;
      const scope = yield* Scope.make();
      let interrupts = false;
      let attempts = 0;
      const delivery = Layer.succeed(GuardHoldDelivery, {
        deliver: () =>
          Effect.suspend(() => {
            attempts++;
            return interrupts
              ? Effect.interrupt
              : Effect.fail(new GuardHoldDeliveryError({ cause: "thread unavailable" }));
          }),
      });
      const context = yield* Layer.build(
        layer.pipe(
          Layer.provide(delivery),
          Layer.provide(environment),
          Layer.provide(SecureRandom.layerWebCrypto),
        ),
      ).pipe(Scope.provide(scope));
      const service = Context.get(context, GuardHoldService);
      const { hold } = yield* service.create({ threadId, proposal: proposal(), origin });
      yield* service.resolve(owner, answer(hold));
      yield* TestClock.adjust("1 second");
      const resolved = attempts;
      interrupts = true;
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual(attempts, resolved + 1);
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual(attempts, resolved + 2);
      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual(attempts, resolved + 2);
    }).pipe(Effect.provide(memory)),
  );
});
