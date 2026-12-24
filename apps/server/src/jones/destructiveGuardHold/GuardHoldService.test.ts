/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test written with service mocks before this rule */
import { assert, describe, it } from "@effect/vitest";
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
