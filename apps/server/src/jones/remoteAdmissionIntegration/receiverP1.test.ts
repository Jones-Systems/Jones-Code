import { encodeJson } from "./json.ts";
import { expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
} from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentSessionPrincipalShape } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import { classifyLaunchEvidence, recoveryIdentities } from "./LaunchRecovery.ts";
import { recordedLaunchResult, terminalLaunchResult } from "./recordedResult.ts";
import { awaitDispatched } from "./receiver.testkit.ts";
import {
  p1Owner,
  p1Scope,
  p1Services,
  receiverP1Layer,
  receiverP1LayerWith,
  writeP1Creation,
} from "./receiverP1.testkit.ts";
const scratch = {
  clientRequestId: "scratch-launch",
  scratch: true,
  message: "Synthetic scratch work",
};
const ids = recoveryIdentities("remote", scratch.clientRequestId);
const target = () => Effect.succeed({ receiverResolvedTarget: "synthetic" });

it.effect.each([false, true])(
  "owner review checks the linked sender's live write authority (downgraded: %s)",
  (downgraded) =>
    Effect.gen(function* () {
      const { sql, intake, admissions, review } = yield* p1Services;
      let sends = 0;
      const params = {
        clientRequestId: "reviewed-send",
        threadId: "destination",
        message: "Review",
      };
      intake.register("t3_thread_send", () => Effect.sync(() => ({ sends: ++sends })), target);
      const held = yield* intake
        .invoke("t3_thread_send", params, p1Scope)
        .pipe(Effect.asVoid, Effect.flip);
      expect(held).toMatchObject({
        code: "remote_admission_pending",
        remoteAdmission: { status: "held" },
      });
      expect(sends).toBe(0);
      const { id, bindingDigest } = held.remoteAdmission!;
      const input = { id, bindingDigest, decision: "approve" } as const;
      if (downgraded) {
        yield* sql`UPDATE auth_sessions SET scopes='["orchestration:read"]' WHERE session_id='remote'`;
        const error = yield* review.decide(input, p1Owner).pipe(Effect.flip);
        expect(error).toMatchObject({
          code: "conflict",
          reason: "authority_changed",
          message: expect.stringMatching(/sender.*write/i),
          current: { admission: { id, status: "held" } },
        });
        expect((yield* admissions.get(id))?.commandId).toBeNull();
        expect(sends).toBe(0);
      } else {
        expect((yield* review.decide(input, p1Owner)).committed).toBe(true);
        yield* awaitDispatched(id);
        expect(yield* intake.invoke("t3_thread_send", params, p1Scope)).toEqual({ sends: 1 });
        expect(sends).toBe(1);
      }
    }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect.each([
  { verdict: "risky", grantUnavailableReason: "risky_request" },
  { verdict: "malicious", grantUnavailableReason: "malicious_request" },
  { verdict: "failed", grantUnavailableReason: "screening_incomplete" },
] as const)(
  "review offers a $verdict request for this request only and refuses a duration clearly",
  ({ verdict, grantUnavailableReason }) =>
    Effect.gen(function* () {
      const { intake, review, sql } = yield* p1Services;
      let sends = 0;
      intake.register("t3_thread_send", () => Effect.sync(() => ({ sends: ++sends })), target);
      yield* intake
        .invoke(
          "t3_thread_send",
          { clientRequestId: "send", threadId: "destination", message: "Synthetic message" },
          p1Scope,
        )
        .pipe(Effect.asVoid, Effect.flip);
      const held = (yield* intake.snapshot()).pending[0]!;
      expect((yield* review.item(held.id, p1Owner)).extension).toMatchObject({
        grantable: false,
        grantUnavailableReason,
      });
      const decision = {
        id: held.id,
        bindingDigest: held.bindingDigest,
        decision: "approve",
      } as const;
      // An older client can still send a duration.
      expect(
        yield* review
          .decide({ ...decision, grant: { durationSeconds: 86400 } }, p1Owner)
          .pipe(Effect.flip),
      ).toMatchObject({
        code: "conflict",
        reason: "grant_ineligible",
        message: expect.stringContaining("Approve this request only"),
        current: { admission: { id: held.id, status: "held" }, grant: null },
      });
      expect(yield* sql`SELECT * FROM jones_remote_admission_grants`).toEqual([]);
      expect(sends).toBe(0);
      expect((yield* review.decide(decision, p1Owner)).grant).toBeNull();
      yield* awaitDispatched(held.id);
      expect(sends).toBe(1);
    }).pipe(
      Effect.provide(
        receiverP1LayerWith(() =>
          verdict === "failed"
            ? Effect.fail("synthetic evaluator failure")
            : Effect.succeed({ verdict: "hold", category: verdict, reason: "Synthetic finding" }),
        ),
      ),
    ),
);

it.effect.each([false, true])(
  "scratch creation binds exact receiver project and enforces managed sends with policy off (revoked before creation: %s)",
  (revokeBeforeCreation) =>
    Effect.gen(function* () {
      const { sql, intake, admissions, evidence, protocol } = yield* p1Services;
      const started = yield* Deferred.make<void>(),
        release = yield* Deferred.make<void>();
      let launches = 0,
        sends = 0;
      intake.register(
        "t3_thread_launch",
        () =>
          Effect.gen(function* () {
            launches++;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            yield* writeP1Creation(sql, ids.hashed, "receiver-scratch-project");
            return { threadId: ids.hashed };
          }),
        target,
      );
      intake.register(
        "t3_thread_send",
        () =>
          Effect.sync(() => {
            sends++;
            return { accepted: true };
          }),
        target,
      );
      yield* intake.invoke("t3_thread_launch", scratch, p1Scope).pipe(Effect.asVoid, Effect.flip);
      const record = (yield* intake.snapshot()).pending[0]!;
      expect(record.envelope.target.projectId).toBeNull();
      yield* intake.decide(
        { ...record, decision: "approve", grant: { durationSeconds: 86400 } },
        p1Owner,
      );
      yield* Deferred.await(started);
      const grant = (yield* sql<{
        grant_id: string;
        generation: number;
      }>`SELECT grant_id,generation FROM jones_remote_admission_grants WHERE admission_id=${record.id}`)[0]!;
      if (revokeBeforeCreation)
        yield* admissions.access.mutateGrant({
          grantId: grant.grant_id,
          expectedGeneration: grant.generation,
          action: "revoke",
          now: DateTime.formatIso(yield* DateTime.now),
        });
      yield* Deferred.succeed(release, undefined);
      const dispatched = yield* awaitDispatched(record.id);
      expect(launches).toBe(1);
      expect(classifyLaunchEvidence(yield* evidence.read(dispatched)).result).toMatchObject({
        outcome: "created",
        threadId: ids.hashed,
        stages: { availability: "available" },
      });
      expect(yield* admissions.access.getGrant(grant.grant_id)).toMatchObject({
        state: revokeBeforeCreation ? "revoked" : "active",
        destination_thread_id: ids.hashed,
      });
      expect(
        (yield* sql`SELECT * FROM jones_remote_managed_scopes WHERE destination_thread_id=${ids.hashed}`)
          .length,
      ).toBe(1);
      yield* sql`UPDATE jones_remote_admission_policy SET policy_json=json_set(policy_json,'$.enabled',json('false'))`;
      const sent = yield* intake
        .invoke(
          "t3_thread_send",
          {
            clientRequestId: "later-send",
            threadId: ids.hashed,
            message: "Later synthetic message",
          },
          p1Scope,
        )
        .pipe(Effect.result);
      expect(sent._tag).toBe(revokeBeforeCreation ? "Failure" : "Success");
      expect(sends).toBe(revokeBeforeCreation ? 0 : 1);
      if (revokeBeforeCreation)
        expect((yield* intake.snapshot()).pending[0]).toMatchObject({ status: "held" });
      // Policy-off observation also validates project against the exact immutable creation event.
      expect(
        (yield* protocol.observe(p1Scope, { clientRequestId: scratch.clientRequestId })).result
          ?.outcome,
      ).toBe("created");
    }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect(
  "scratch recovery rejects missing, unrelated or conflicting creation project evidence",
  () =>
    Effect.gen(function* () {
      const { sql, intake, admissions, evidence, protocol } = yield* p1Services;
      intake.register("t3_thread_launch", () => Effect.die("held launch must not run"), target);
      yield* intake.invoke("t3_thread_launch", scratch, p1Scope).pipe(Effect.asVoid, Effect.flip);
      const record = (yield* intake.snapshot()).pending[0]!;
      yield* writeP1Creation(sql, ids.hashed, "receiver-scratch-project");
      const classify = () => evidence.read(record).pipe(Effect.map(classifyLaunchEvidence));
      expect((yield* classify()).result.outcome).toBe("created");
      yield* sql`UPDATE orchestration_command_receipts SET result_sequence=0`;
      expect((yield* classify()).result.outcome).toBe("unknown");
      yield* sql`UPDATE orchestration_command_receipts SET result_sequence=(SELECT sequence FROM orchestration_events WHERE command_id=${ids.hashed})`;
      const original = (yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM orchestration_events`)[0]!.payload_json;
      yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.projectId','other-project')`;
      expect((yield* classify()).evidence.contradictions).toContain("project_mismatch");
      yield* sql`UPDATE orchestration_events SET payload_json=${original},command_id='unrelated-command'`;
      expect((yield* classify()).result.outcome).toBe("unknown");
      yield* sql`UPDATE orchestration_events SET command_id=${ids.hashed},payload_json=json_set(payload_json,'$.id','unrelated-thread')`;
      expect((yield* classify()).result.outcome).toBe("unknown");
      yield* sql`DELETE FROM orchestration_events`;
      expect((yield* classify()).result.outcome).toBe("unknown");
      expect(yield* sql`SELECT * FROM jones_remote_managed_scopes`).toEqual([]);
      // No-admission policy-off observation cannot self-validate the shell's asserted project either.
      yield* sql`DELETE FROM jones_remote_admissions`;
      expect(
        (yield* protocol.observe(p1Scope, { clientRequestId: scratch.clientRequestId })).result
          ?.outcome,
      ).toBe("unknown");
      expect(yield* admissions.get(record.id)).toBeNull();
    }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect(
  "restart closes an abandoned dispatch as observable unknown, never re-enters the handler, and preserves the result on read/ack",
  () =>
    Effect.gen(function* () {
      const { sql, intake, protocol, review } = yield* p1Services;
      let calls = 0;
      intake.register(
        "t3_thread_launch",
        () =>
          Effect.sync(() => {
            calls++;
            return {};
          }),
        target,
      );
      yield* intake.invoke("t3_thread_launch", scratch, p1Scope).pipe(Effect.asVoid, Effect.flip);
      const record = (yield* intake.snapshot()).pending[0]!;
      yield* sql`UPDATE jones_remote_admissions SET status='dispatching',command_id=${`admission:${record.id}`} WHERE id=${record.id}`;
      expect(
        (yield* protocol.observe(p1Scope, { clientRequestId: scratch.clientRequestId })).result,
      ).toBeNull();
      // This service did not claim the row: it models a new receiver process recovering durable state.
      yield* intake.resumeApproved();
      yield* awaitDispatched(record.id);
      expect(calls).toBe(0);
      const stored = yield* sql`SELECT * FROM jones_remote_admission_results`;
      const observed = yield* protocol.observe(p1Scope, {
        clientRequestId: scratch.clientRequestId,
      });
      expect(observed.result).toMatchObject({
        outcome: "unknown",
        threadId: null,
        stages: { creation: "unknown", availability: "unknown", initialMessage: "unconfirmed" },
      });
      expect((yield* review.item(record.id, p1Owner)).extension.result).toEqual(observed.result);
      expect((yield* protocol.status(p1Scope, {})).after).not.toBe("peer:remote:0");
      yield* protocol.ack(p1Scope, {
        clientRequestId: scratch.clientRequestId,
        disposition: "delivered",
      });
      yield* protocol.ack(p1Scope, {
        clientRequestId: scratch.clientRequestId,
        disposition: "delivered",
      });
      expect((yield* sql`SELECT * FROM jones_remote_admission_result_acks`).length).toBe(1);
      expect(yield* sql`SELECT * FROM jones_remote_admission_results`).toEqual(stored);
    }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("approving a request whose target changed closes it and tells both sides why", () =>
  Effect.gen(function* () {
    const { sql, intake, protocol, review } = yield* p1Services;
    let model = "first";
    intake.register(
      "t3_thread_launch",
      () => Effect.die("an outdated launch must never dispatch"),
      () => Effect.succeed({ model }),
    );
    yield* intake.invoke("t3_thread_launch", scratch, p1Scope).pipe(Effect.asVoid, Effect.flip);
    const { id, bindingDigest } = (yield* intake.snapshot()).pending[0]!;
    const before = (yield* protocol.status(p1Scope, {})).after;
    model = "second";
    expect(
      yield* review
        .decide(
          { id, bindingDigest, decision: "approve", grant: { durationSeconds: 3600 } },
          p1Owner,
        )
        .pipe(Effect.flip),
    ).toMatchObject({
      code: "conflict",
      reason: "state_changed",
      message: "The receiving target configuration changed. Submit a new request.",
      current: { admission: { id, status: "denied" }, grant: null },
    });
    expect((yield* protocol.status(p1Scope, {})).after).not.toBe(before);
    expect(
      (yield* protocol.observe(p1Scope, { clientRequestId: scratch.clientRequestId })).result
        ?.outcome,
    ).toBe("refused");
    expect(yield* sql`SELECT * FROM jones_remote_admission_grants`).toEqual([]);
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect.each(["deny", "withdraw"] as const)(
  "a held launch's %s projects a definite pre-dispatch refusal to both readers without inventing a receipt",
  (action) =>
    Effect.gen(function* () {
      const { sql, intake, protocol, review } = yield* p1Services;
      intake.register(
        "t3_thread_launch",
        () => Effect.die("refused launch must never dispatch"),
        target,
      );
      yield* intake.invoke("t3_thread_launch", scratch, p1Scope).pipe(Effect.asVoid, Effect.flip);
      const record = (yield* intake.snapshot()).pending[0]!;
      const before = (yield* protocol.status(p1Scope, {})).after;
      if (action === "deny") yield* intake.decide({ ...record, decision: "deny" }, p1Owner);
      else yield* intake.withdraw(record, "remote");
      const terminal = (yield* protocol.status(p1Scope, {})).after;
      expect(terminal).not.toBe(before);
      if (action === "withdraw") {
        yield* intake.withdraw(record, "remote");
        expect((yield* protocol.status(p1Scope, {})).after).toBe(terminal);
      }
      const observed = yield* protocol.observe(p1Scope, {
        clientRequestId: scratch.clientRequestId,
      });
      expect(observed.result).toMatchObject({
        outcome: "refused",
        threadId: null,
        stages: { creation: "refused", providerProgress: "not_started" },
      });
      expect((yield* review.item(record.id, p1Owner)).extension.result).toEqual(observed.result);
      expect(yield* sql`SELECT * FROM jones_remote_admission_results`).toEqual([]);
      expect(yield* sql`SELECT * FROM orchestration_command_receipts`).toEqual([]);
    }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect(
  "legacy generic terminal failure is unknown, live holds stay pending, and exact stored evidence wins unchanged",
  () =>
    Effect.gen(function* () {
      const { sql, intake, protocol, review } = yield* p1Services;
      intake.register("t3_thread_launch", () => Effect.die("not dispatched here"), target);
      yield* intake.invoke("t3_thread_launch", scratch, p1Scope).pipe(Effect.asVoid, Effect.flip);
      const record = (yield* intake.snapshot()).pending[0]!;
      expect(yield* recordedLaunchResult(sql, record.id)).toBeNull();
      yield* sql`UPDATE jones_remote_admissions SET status='dispatched',command_id=${`admission:${record.id}`} WHERE id=${record.id}`;
      const legacy = encodeJson({
        ok: false,
        value: { code: "orchestration_error", message: "Interrupted" },
      });
      yield* sql`INSERT INTO jones_remote_admission_results VALUES(${record.id},${legacy})`;
      const unknown = yield* recordedLaunchResult(sql, record.id);
      expect(unknown?.outcome).toBe("unknown");
      expect((yield* review.item(record.id, p1Owner)).extension.result).toEqual(unknown);
      expect(
        (yield* protocol.observe(p1Scope, { clientRequestId: scratch.clientRequestId })).result,
      ).toEqual(unknown);
      expect(
        (yield* sql<{
          result_json: string;
        }>`SELECT result_json FROM jones_remote_admission_results`)[0]?.result_json,
      ).toBe(legacy);
      // Fixture simulates a pre-existing positive immutable result, never a production rewrite.
      const positive = {
        ...unknown!,
        outcome: "created" as const,
        threadId: ids.hashed,
        stages: { ...unknown!.stages, creation: "confirmed" as const },
        reasonCode: "creation_receipt",
      };
      yield* sql`DELETE FROM jones_remote_admission_results WHERE admission_id=${record.id}`;
      const exact = encodeJson({ ok: true, value: {}, launchResult: positive });
      yield* sql`INSERT INTO jones_remote_admission_results VALUES(${record.id},${exact})`;
      expect(yield* recordedLaunchResult(sql, record.id)).toEqual(positive);
      expect(
        (yield* sql<{
          result_json: string;
        }>`SELECT result_json FROM jones_remote_admission_results`)[0]?.result_json,
      ).toBe(exact);
    }).pipe(Effect.provide(receiverP1Layer)),
);

it("a denial carrying a dispatch claim cannot be projected as no-effect refusal", () => {
  expect(
    terminalLaunchResult({
      status: "denied",
      commandId: "admission:claimed",
      recordedAt: "2026-11-16T00:00:00.000Z",
      initialMessageRequested: true,
    }),
  ).toMatchObject({
    outcome: "unknown",
    threadId: null,
    stages: { creation: "unknown", initialMessage: "unconfirmed", providerProgress: "unknown" },
  });
});

const session = (
  subject: string,
  method: EnvironmentSessionPrincipalShape["method"] = "bearer-access-token",
  scopes: ReadonlyArray<string> = AuthStandardClientScopes,
) =>
  ({
    sessionId: AuthSessionId.make(subject),
    subject,
    method,
    scopes: new Set(scopes),
  }) as EnvironmentSessionPrincipalShape;

it.effect("a paired app reads whether screening is on, and still cannot decide or change it", () =>
  Effect.gen(function* () {
    const { sql, intake, review } = yield* p1Services;
    const paired = [
      session("one-time-token"),
      session("one-time-token", "dpop-access-token"),
      session("cloud-connect", "dpop-access-token"),
      // The link a headless server prints at startup.
      session("administrative-bootstrap"),
    ];
    for (const principal of paired)
      expect(yield* review.capabilities(principal)).toMatchObject({
        principal: { canDecide: false },
        screeningEnabled: true,
      });
    expect(yield* review.capabilities(p1Owner)).toMatchObject({
      principal: { canDecide: true },
      screeningEnabled: true,
    });
    yield* intake.updatePolicy({
      enabled: false,
      expectedRevision: (yield* intake.snapshot()).policy.revision,
      modelSelection: null,
    });
    expect((yield* review.capabilities(paired[0]!)).screeningEnabled).toBe(false);
    const refused = yield* review
      .decide({ id: "any", bindingDigest: "a".repeat(64), decision: "approve" }, paired[0]!)
      .pipe(Effect.flip);
    expect(refused).toMatchObject({ code: "owner_required" });
    // An unreadable policy is unreported, never "off", and discovery still answers.
    yield* sql`UPDATE jones_remote_admission_policy SET policy_json='{}'`;
    const unreadable = yield* review.capabilities(paired[0]!);
    expect(unreadable.features.reviewV2).toBe(true);
    expect(unreadable).not.toHaveProperty("screeningEnabled");
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("agents, CLI tokens and narrow or unknown sessions learn nothing about screening", () =>
  Effect.gen(function* () {
    const { review } = yield* p1Services;
    for (const principal of [
      session("mcp-client"),
      session("mcp-client", "browser-session-cookie"),
      session("mcp-approval:full-access"),
      session("cli-issued-session"),
      session("voice-capture"),
      session("brand-new-credential"),
      session("one-time-token", "bearer-access-token", [AuthOrchestrationReadScope]),
      session("administrative-bootstrap", "bearer-access-token", [AuthAccessWriteScope]),
    ])
      expect(yield* review.capabilities(principal)).not.toHaveProperty("screeningEnabled");
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect.each(["approve", "deny"] as const)(
  "a key-bound owner phone can %s only the exact held launch, once",
  (decision) =>
    Effect.gen(function* () {
      const { intake, review, admissions } = yield* p1Services;
      const phone = {
        ...session("one-time-token", "dpop-access-token", [...p1Owner.scopes]),
        proofKeyThumbprint: "synthetic-key",
      };
      let launches = 0;
      intake.register(
        "t3_thread_launch",
        () => Effect.sync(() => ({ launches: ++launches })),
        target,
      );
      yield* intake.invoke("t3_thread_launch", scratch, p1Scope).pipe(Effect.asVoid, Effect.flip);
      expect((yield* review.capabilities(phone)).principal).toMatchObject({
        canDecide: false,
        canDecideOnce: true,
      });
      const [held] = (yield* review.page({ view: "current" }, phone)).items;
      const { id, bindingDigest } = held!.record;
      const input = { id, bindingDigest, decision };
      for (const other of [
        { ...phone, subject: "mcp-client" },
        { ...phone, subject: "mcp-approval:full-access" },
        session("one-time-token", "dpop-access-token", [...p1Owner.scopes]),
        session("one-time-token", "dpop-access-token"),
        session("one-time-token", "bearer-access-token", [...p1Owner.scopes]),
        { ...phone, subject: "cloud-connect" },
      ]) {
        expect((yield* review.capabilities(other)).principal.canDecideOnce).toBe(false);
        expect(yield* review.decide(input, other).pipe(Effect.flip)).toMatchObject({
          code: "owner_required",
        });
      }
      expect(
        yield* review.decide({ ...input, bindingDigest: "0".repeat(64) }, phone).pipe(Effect.flip),
      ).toMatchObject({ code: "conflict", reason: "binding_changed" });
      expect(
        yield* review
          .decide({ ...input, decision: "approve", grant: { durationSeconds: 3600 } }, phone)
          .pipe(Effect.flip),
      ).toMatchObject({ code: "owner_required" });
      expect((yield* admissions.get(id))?.status).toBe("held");
      expect(launches).toBe(0);
      const result = yield* review.decide(input, phone);
      expect(result.record).toMatchObject({
        id,
        bindingDigest,
        resolvedBy: phone.sessionId,
        status: decision === "approve" ? "approved" : "denied",
      });
      if (decision === "approve") yield* awaitDispatched(id);
      expect((yield* review.item(id, phone)).record.status).toBe(
        decision === "approve" ? "dispatched" : "denied",
      );
      expect(launches).toBe(decision === "approve" ? 1 : 0);
    }).pipe(Effect.provide(receiverP1Layer)),
);
