import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import type { RemoteAdmissionEnvelope } from "@t3tools/contracts/jones/remoteAdmission";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import admissionMigration from "../persistence/Migrations/116_JonesRemoteAdmission.ts";
import reviewMigration from "../persistence/Migrations/157_JonesRemoteAdmissionReview.ts";
import * as Admission from "./RemoteAdmission.ts";
import { TIMED_APPROVAL_ENDED_REASON, type AccessBinding } from "./ReceiverAccess.ts";

const memory = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* admissionMigration;
    yield* reviewMigration;
  }),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
const testLayer = Admission.layerWithEvaluator(() =>
  Effect.succeed({ verdict: "pass", category: "none", reason: "ordinary" }),
).pipe(Layer.provideMerge(memory));
const binding: AccessBinding = {
  receiverEnvironmentId: "receiver",
  originEnvironmentId: "origin",
  originThreadId: "origin-thread",
  destinationThreadId: "destination",
  sessionId: "session",
  operation: "t3_thread_send",
  runtimeMode: "full-access",
  interactionMode: "default",
};
const policy = { enabled: false, revision: "policy", modelSelection: null };
const envelope: RemoteAdmissionEnvelope = {
  identity: { clientId: "session", linkId: "link" },
  operation: "t3_thread_send",
  payload: { text: "synthetic" },
  target: {
    projectId: "project",
    threadId: "destination",
    runtimeMode: "full-access",
    interactionMode: "default",
  },
  receiverPolicy: policy,
};
const now = "2026-11-16T12:00:00.000Z";
const owner = { kind: "human-owner", subject: "owner" } as const;
/** A receiver whose thread was approved for one day at `approvedAt`. */
const setupApprovedAt = Effect.fn(function* (approvedAt: string, ceiling = binding) {
  const service = yield* Admission.RemoteAdmission;
  const sql = yield* SqlClient.SqlClient;
  const grant = yield* sql.withTransaction(
    service.access.createGrantInTransaction({
      admissionId: "establish",
      binding: ceiling,
      durationSeconds: 86400,
      now: approvedAt,
    }),
  );
  return { service, sql, grant };
});
const setup = setupApprovedAt("2099-01-01T00:00:00.000Z");
const request = (id: string) => ({ idempotencyKey: id, envelope, accessBinding: binding });

it.effect(
  "policy-off managed pass after revoke is held; once owner approval grants only its permit",
  () =>
    Effect.gen(function* () {
      const { service, grant } = yield* setup;
      yield* service.access.mutateGrant({
        grantId: grant.grant_id,
        expectedGeneration: 1,
        action: "revoke",
        now,
      });
      const held = yield* service.request(request("blocked"));
      expect(held.status).toBe("held");
      expect(held.category).toBe("out_of_scope");
      const approved = yield* service.resolve({ ...held, decision: "approve", principal: owner });
      expect(
        (yield* service.claimDispatch({ ...approved, commandId: "command", currentPolicy: policy }))
          .claimed,
      ).toBe(true);
      expect((yield* service.access.listGrants()).length).toBe(1);
      expect((yield* service.request(request("next"))).status).toBe("held");
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "generation changes invalidate queued leases, but duplicate claimed rows never demote",
  () =>
    Effect.gen(function* () {
      const { service, grant } = yield* setup;
      const queued = yield* service.request(request("queued"));
      expect(queued.status).toBe("passed");
      yield* service.access.mutateGrant({
        grantId: grant.grant_id,
        expectedGeneration: 1,
        action: "update",
        durationSeconds: 3600,
        now: "2099-01-01T01:00:00.000Z",
      });
      const deniedClaim = yield* service.claimDispatch({
        ...queued,
        commandId: "queued-command",
        currentPolicy: policy,
      });
      expect(deniedClaim.claimed).toBe(false);
      expect(deniedClaim.record.id).toBe(queued.id);
      expect(deniedClaim.record.status).toBe("held");
      const claimed = yield* service.request(request("claimed"));
      expect(
        (yield* service.claimDispatch({
          ...claimed,
          commandId: "claimed-command",
          currentPolicy: policy,
        })).claimed,
      ).toBe(true);
      yield* service.access.mutateGrant({
        grantId: grant.grant_id,
        expectedGeneration: 2,
        action: "revoke",
        now,
      });
      const duplicate = yield* service.claimDispatch({
        ...claimed,
        commandId: "claimed-command",
        currentPolicy: { ...policy, revision: "changed" },
        checkCurrentAuthority: () =>
          Effect.die("duplicate must not invoke current-authority callback"),
      });
      expect(duplicate.claimed).toBe(false);
      expect(duplicate.record.status).toBe("dispatching");
    }).pipe(Effect.provide(testLayer)),
);

it.effect("revoke invalidates an owner permit and never migrates it to a restored lease", () =>
  Effect.gen(function* () {
    const { service, grant } = yield* setup;
    const held = yield* service.request({
      ...request("attachment"),
      envelope: { ...envelope, operation: "t3_thread_send_attachments" },
    });
    const approved = yield* service.resolve({ ...held, decision: "approve", principal: owner });
    yield* service.access.mutateGrant({
      grantId: grant.grant_id,
      expectedGeneration: 1,
      action: "revoke",
      now,
    });
    const result = yield* service.claimDispatch({
      ...approved,
      commandId: "attachment-command",
      currentPolicy: policy,
    });
    expect(result.claimed).toBe(false);
    expect(result.record.status).toBe("held");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("restore replay returns successor current state and does not extend or revive it", () =>
  Effect.gen(function* () {
    const { service, grant } = yield* setup;
    yield* service.access.mutateGrant({
      grantId: grant.grant_id,
      expectedGeneration: 1,
      action: "revoke",
      now,
    });
    const held = yield* service.request(request("waiting"));
    const input = {
      predecessorId: grant.grant_id,
      expectedGeneration: 2,
      commandKey: "restore",
      durationSeconds: 3600,
      binding,
      now,
      authorize: () => Effect.succeed(true),
    };
    const restored = yield* service.access.restore(input);
    yield* service.access.mutateGrant({
      grantId: restored.grant_id,
      expectedGeneration: 1,
      action: "revoke",
      now,
    });
    const replay = yield* service.access.restore({ ...input, now: "2099-02-01T00:00:00.000Z" });
    expect(replay.state).toBe("revoked");
    expect(replay.expires_at).toBe(restored.expires_at);
    expect((yield* service.get(held.id))?.status).toBe("held");
    expect(
      (yield* service.access.restore({ ...input, commandKey: "other" }).pipe(Effect.flip))._tag,
    ).toBe("ReceiverAccessConflict");
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "retention preserves restored grant ancestry while the successor is live or recently terminal",
  () =>
    Effect.gen(function* () {
      const { service, sql, grant } = yield* setup;
      yield* service.access.mutateGrant({
        grantId: grant.grant_id,
        expectedGeneration: 1,
        action: "revoke",
        now,
      });
      const restored = yield* service.access.restore({
        predecessorId: grant.grant_id,
        expectedGeneration: 2,
        commandKey: "retained-restore",
        durationSeconds: 86400,
        binding,
        now: "2099-01-01T00:00:00.000Z",
        authorize: () => Effect.succeed(true),
      });
      yield* service.retention.prune("2099-01-01T12:00:00.000Z");
      expect((yield* service.access.getGrant(grant.grant_id))?.state).toBe("revoked");
      expect((yield* service.access.getGrant(restored.grant_id))?.state).toBe("active");
      expect((yield* sql`SELECT * FROM jones_remote_admission_grant_restores`).length).toBe(1);
      yield* service.access.mutateGrant({
        grantId: restored.grant_id,
        expectedGeneration: 1,
        action: "revoke",
        now: "2099-01-02T00:00:00.000Z",
      });
      yield* service.retention.prune("2099-01-03T00:00:00.000Z");
      expect((yield* service.access.getGrant(grant.grant_id))?.state).toBe("revoked");
      yield* service.retention.prune("2100-01-01T00:00:00.000Z");
      expect(yield* service.access.getGrant(grant.grant_id)).toBeNull();
      expect(yield* service.access.getGrant(restored.grant_id)).toBeNull();
      expect((yield* sql`SELECT * FROM jones_remote_admission_grant_restores`).length).toBe(0);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "exact creation after pending revoke establishes restriction without activating lease",
  () =>
    Effect.gen(function* () {
      const service = yield* Admission.RemoteAdmission;
      const sql = yield* SqlClient.SqlClient;
      const pending = yield* sql.withTransaction(
        service.access.createGrantInTransaction({
          admissionId: "launch",
          binding: { ...binding, destinationThreadId: null },
          durationSeconds: 3600,
          now,
        }),
      );
      yield* service.access.mutateGrant({
        grantId: pending.grant_id,
        expectedGeneration: 1,
        action: "revoke",
        now,
      });
      const recovered = yield* sql.withTransaction(
        service.access.activateInTransaction({
          admissionId: "launch",
          expectedGeneration: 1,
          destinationThreadId: "destination",
          now,
        }),
      );
      expect(recovered?.state).toBe("revoked");
      expect((yield* service.request(request("after-recovery"))).status).toBe("held");
    }).pipe(Effect.provide(testLayer)),
);

it.effect("folding 101 details preserves held links and repeats remain extra arrivals", () =>
  Effect.gen(function* () {
    const { service, sql, grant } = yield* setup;
    yield* service.access.mutateGrant({
      grantId: grant.grant_id,
      expectedGeneration: 1,
      action: "revoke",
      now,
    });
    const first = yield* service.request(request("audit-0"));
    for (let i = 1; i < 101; i++) yield* service.request(request(`audit-${i}`));
    yield* service.request(request("audit-0"));
    const details = (yield* sql<{
      n: number;
    }>`SELECT COUNT(*) n FROM jones_remote_admission_blocked_events`)[0]!.n;
    const marks = (yield* sql<{
      n: number;
    }>`SELECT COUNT(*) n FROM jones_remote_admission_blocked_marks`)[0]!.n;
    const totals = (yield* sql<{
      n: number;
    }>`SELECT SUM(logical_events) n FROM jones_remote_admission_blocked_summaries`)[0]!.n;
    expect(details).toBe(100);
    expect(marks).toBe(101);
    expect(totals).toBe(1);
    expect((yield* service.get(first.id))?.status).toBe("held");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("retention preserves restriction, unresolved notices and predecessor fences", () =>
  Effect.gen(function* () {
    const { service, sql, grant } = yield* setup;
    yield* service.access.mutateGrant({
      grantId: grant.grant_id,
      expectedGeneration: 1,
      action: "revoke",
      now,
    });
    yield* sql`INSERT INTO jones_remote_admission_fences VALUES('session','old-key','old','new','superseded',${now})`;
    yield* sql`INSERT INTO jones_remote_admission_recovered_notices(receiver_environment_id,admission_id,recovered_revision,
    session_id,root_admission_id,root_observation_key,return_binding_json,evidence_digest,result_json,state,created_at)
    VALUES('receiver','unknown',1,'session','root','root-observation','{}','digest','{}','unregistered',${now})`;
    yield* sql`INSERT INTO jones_remote_origin_return_anchors(root_observation_key,peer_environment_id,session_id,return_binding_json)
    VALUES('root-observation','receiver','session','{}')`;
    yield* service.retention.prune("2100-01-01T00:00:00.000Z");
    expect((yield* sql`SELECT * FROM jones_remote_admission_recovered_notices`).length).toBe(1);
    expect((yield* sql`SELECT * FROM jones_remote_origin_return_anchors`).length).toBe(1);
    expect(yield* service.access.getGrant(grant.grant_id)).toBeNull();
    expect((yield* sql`SELECT * FROM jones_remote_managed_scopes`).length).toBe(1);
    expect((yield* sql`SELECT * FROM jones_remote_admission_fences`).length).toBe(1);
    expect((yield* service.request(request("after-prune"))).status).toBe("held");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("duration validation and immutable binding reject widening an existing grant", () =>
  Effect.gen(function* () {
    const { service, sql, grant } = yield* setup;
    expect(
      (yield* service.access
        .mutateGrant({
          grantId: grant.grant_id,
          expectedGeneration: 1,
          action: "update",
          durationSeconds: 42,
          now,
        })
        .pipe(Effect.flip))._tag,
    ).toBe("ReceiverAccessUnavailable");
    const changed =
      yield* sql`UPDATE jones_remote_admission_grants SET session_id='different' WHERE grant_id=${grant.grant_id}`.pipe(
        Effect.exit,
      );
    expect(changed._tag).toBe("Failure");
    expect((yield* service.access.getGrant(grant.grant_id))?.generation).toBe(1);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "missing origin and re-pair are held while a same-session reconnect keeps its exact lease",
  () =>
    Effect.gen(function* () {
      const { service } = yield* setup;
      expect((yield* service.request(request("reconnect"))).status).toBe("passed");
      const repaired = yield* service.request({
        ...request("re-pair"),
        envelope: { ...envelope, identity: { clientId: "replacement", linkId: "link" } },
        accessBinding: { ...binding, sessionId: "replacement" },
      });
      expect(repaired.status).toBe("held");
      expect(repaired.reason).toContain("session_not_bound");
      const missing = yield* service.request({ idempotencyKey: "missing", envelope });
      expect(missing.status).toBe("held");
      expect(missing.reason).toContain("identity_unresolved");
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "malicious under an active lease remains ordinary owner-held and is audited without blocked counts",
  () =>
    Effect.gen(function* () {
      const { service, sql } = yield* setup;
      const held = yield* service.request({
        ...request("malicious"),
        envelope: {
          ...envelope,
          receiverPolicy: {
            ...policy,
            enabled: true,
            modelSelection: {
              instanceId: ProviderInstanceId.make("synthetic"),
              model: "synthetic",
            },
          },
        },
      });
      expect(held.status).toBe("held");
      expect(held.category).toBe("malicious");
      expect(
        (yield* sql`SELECT * FROM jones_remote_admission_blocked_marks WHERE admission_id=${held.id}`)
          .length,
      ).toBe(0);
      expect(
        (yield* sql`SELECT * FROM jones_remote_admission_blocked_events WHERE admission_id=${held.id}`)
          .length,
      ).toBe(1);
      const approved = yield* service.resolve({ ...held, decision: "approve", principal: owner });
      expect(
        (yield* service.claimDispatch({
          ...approved,
          commandId: "malicious-owner-command",
          currentPolicy: held.envelope.receiverPolicy,
        })).claimed,
      ).toBe(true);
    }).pipe(
      Effect.provide(
        Admission.layerWithEvaluator(() =>
          Effect.succeed({
            verdict: "hold",
            category: "malicious",
            reason: "Owner review required.",
          }),
        ).pipe(Layer.provideMerge(memory)),
      ),
    ),
);

it.effect(
  "notice detail pruning retains exact-session dedup and ordinary acknowledgement bindings",
  () =>
    Effect.gen(function* () {
      const service = yield* Admission.RemoteAdmission;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO jones_remote_admission_recovered_notices(receiver_environment_id,admission_id,recovered_revision,
    session_id,root_admission_id,root_observation_key,return_binding_json,evidence_digest,result_json,state,created_at,acknowledged_at)
    VALUES('receiver','recovered',1,'bound-session','root','root-key','{}','digest','{}','delivered',${now},${now})`;
      yield* sql`INSERT INTO jones_remote_admission_observation_acks VALUES('bound-session','root-key','launch',NULL,'delivered',${now})`;
      yield* service.retention.prune("2100-01-01T00:00:00.000Z");
      expect((yield* sql`SELECT * FROM jones_remote_admission_recovered_notices`).length).toBe(0);
      const tombstones = yield* sql<{
        session_id: string;
        disposition: string;
      }>`SELECT * FROM jones_remote_admission_notice_tombstones`;
      expect(tombstones[0]?.session_id).toBe("bound-session");
      expect(tombstones[0]?.disposition).toBe("delivered");
      expect(
        (yield* sql`SELECT * FROM jones_remote_admission_observation_acks WHERE session_id='bound-session'`)
          .length,
      ).toBe(1);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "conflicting notice tombstone preserves detail rather than losing exact-session authority",
  () =>
    Effect.gen(function* () {
      const service = yield* Admission.RemoteAdmission;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO jones_remote_admission_recovered_notices(receiver_environment_id,admission_id,recovered_revision,
    session_id,root_admission_id,root_observation_key,return_binding_json,evidence_digest,result_json,state,created_at,acknowledged_at)
    VALUES('receiver','conflicting',1,'original-session','root','root-key','{}','digest','{}','delivered',${now},${now})`;
      yield* sql`INSERT INTO jones_remote_admission_notice_tombstones VALUES('receiver','conflicting',1,'other-session','digest','delivered')`;
      yield* service.retention.prune("2100-01-01T00:00:00.000Z");
      const notices = yield* sql<{
        session_id: string;
      }>`SELECT * FROM jones_remote_admission_recovered_notices WHERE admission_id='conflicting'`;
      expect(notices[0]?.session_id).toBe("original-session");
    }).pipe(Effect.provide(testLayer)),
);

describe("owner-only screening", () => {
  type Verdict = "pass" | "out_of_scope" | "risky" | "malicious" | "failed";
  const reasonFor = (verdict: Verdict) => `Synthetic ${verdict} finding.`;
  /** Each request names the verdict its screening returns. */
  const screeningLayer = Admission.layerWithEvaluator((envelope) => {
    const { verdict } = envelope.payload as { verdict: Verdict };
    if (verdict === "failed") return Effect.fail("synthetic evaluator failure");
    return Effect.succeed({
      verdict: verdict === "pass" ? "pass" : "hold",
      category: verdict === "pass" ? "none" : verdict,
      reason: reasonFor(verdict),
    });
  }).pipe(Layer.provideMerge(memory));
  const screeningPolicy = {
    enabled: true,
    revision: "policy",
    modelSelection: { instanceId: ProviderInstanceId.make("synthetic"), model: "synthetic" },
  };
  const screened = (id: string, verdict: Verdict) => ({
    ...request(id),
    envelope: { ...envelope, payload: { verdict }, receiverPolicy: screeningPolicy },
  });
  const screeningApprovedAt = Effect.fn(function* (start: string, ceiling = binding) {
    const { service, sql, grant } = yield* setupApprovedAt(start, ceiling);
    const claim = (record: { readonly id: string; readonly bindingDigest: string }) =>
      service.claimDispatch({
        ...record,
        commandId: `command-${record.id}`,
        currentPolicy: screeningPolicy,
      });
    const blocked = () =>
      sql<{ admission_id: string; reason: string }>`
      SELECT admission_id,reason FROM jones_remote_admission_blocked_marks`;
    return { service, sql, grant, claim, blocked };
  });
  const approvedAt = "2099-01-01T00:00:00.000Z";
  const activeApproval = screeningApprovedAt(approvedAt);
  // The test clock starts at 1970-01-01, so a one-day approval from here has already ended.
  const longAgo = "1969-12-01T00:00:00.000Z";

  it.effect("an active timed approval covers standard requests but never a risky one", () =>
    Effect.gen(function* () {
      const { service, sql, grant, claim } = yield* activeApproval;
      const passed = yield* service.request(screened("passed", "pass"));
      const covered = yield* service.request(screened("covered", "out_of_scope"));
      expect([passed.status, covered.status]).toEqual(["passed", "approved"]);
      expect((yield* claim(passed)).claimed).toBe(true);
      expect((yield* claim(covered)).claimed).toBe(true);

      const risky = yield* service.request(screened("risky", "risky"));
      expect(risky).toMatchObject({
        status: "held",
        category: "risky",
        reason: reasonFor("risky"),
      });
      expect(
        yield* sql`SELECT * FROM jones_remote_admission_access_basis WHERE admission_id=${risky.id}`,
      ).toEqual([]);
      // An ordinary hold, so it raises a card instead of landing in Blocked.
      expect(yield* sql`SELECT * FROM jones_remote_admission_blocked_marks`).toEqual([]);
      expect((yield* service.request(screened("risky", "risky"))).status).toBe("held");
      expect(yield* service.access.getGrant(grant.grant_id)).toEqual(grant);
    }).pipe(Effect.provide(screeningLayer)),
  );

  it.effect("failed screening under an active timed approval waits for the owner", () =>
    Effect.gen(function* () {
      const { service } = yield* activeApproval;
      expect(yield* service.request(screened("failed", "failed"))).toMatchObject({
        status: "held",
        category: "evaluation_unavailable",
      });
    }).pipe(Effect.provide(screeningLayer)),
  );

  it.effect(
    "approving one risky request dispatches it alone and leaves the timed approval as is",
    () =>
      Effect.gen(function* () {
        const { service, grant, claim } = yield* activeApproval;
        const first = yield* service.request(screened("first", "risky"));
        const second = yield* service.request(screened("second", "risky"));
        const approved = yield* service.resolve({
          ...first,
          decision: "approve",
          principal: owner,
        });
        expect((yield* claim(approved)).claimed).toBe(true);
        // The same claim again is a replay, not a second dispatch.
        expect((yield* claim(approved)).claimed).toBe(false);
        expect((yield* service.get(second.id))?.status).toBe("held");
        expect((yield* service.request(screened("third", "risky"))).status).toBe("held");
        expect(yield* service.access.listGrants()).toEqual([grant]);
        const standard = yield* service.request(screened("standard", "out_of_scope"));
        expect(standard.status).toBe("approved");
        expect((yield* claim(standard)).claimed).toBe(true);
      }).pipe(Effect.provide(screeningLayer)),
  );

  it.effect.each(["risky", "malicious", "failed"] as const)(
    "refuses a duration on a %s request without any effect",
    (verdict) =>
      Effect.gen(function* () {
        const { service, sql, grant } = yield* activeApproval;
        const held = yield* service.request(screened("held", verdict));
        const changes = yield* sql`SELECT * FROM jones_remote_admission_changes`;
        const refused = yield* service
          .resolve({ ...held, decision: "approve", principal: owner, durationSeconds: 86400 })
          .pipe(Effect.flip);
        expect(refused._tag).toBe("ReceiverAccessGrantIneligible");
        expect(yield* service.get(held.id)).toEqual(held);
        expect(yield* service.access.listGrants()).toEqual([grant]);
        expect(yield* sql`SELECT * FROM jones_remote_admission_changes`).toEqual(changes);
        expect(
          (yield* service.resolve({ ...held, decision: "approve", principal: owner })).status,
        ).toBe("approved");
      }).pipe(Effect.provide(screeningLayer)),
  );

  it.effect("a risky request already approved by a lease goes back to the owner at dispatch", () =>
    Effect.gen(function* () {
      const { service, sql, grant, claim } = yield* activeApproval;
      const held = yield* service.request(screened("queued", "risky"));
      // What an earlier receiver stored for a request that its timed approval released.
      yield* sql`UPDATE jones_remote_admissions SET status='approved' WHERE id=${held.id}`;
      const scope = (yield* service.access.findScope(binding))!;
      yield* sql`INSERT INTO jones_remote_admission_access_basis(admission_id,managed_scope_id,kind,grant_id,generation)
      VALUES(${held.id},${scope.managed_scope_id},'lease',${grant.grant_id},${grant.generation})`;
      const claimed = yield* claim(held);
      expect(claimed).toMatchObject({
        claimed: false,
        record: { status: "held", category: "risky", reason: reasonFor("risky") },
      });
      const approved = yield* service.resolve({ ...held, decision: "approve", principal: owner });
      expect((yield* claim(approved)).claimed).toBe(true);
    }).pipe(Effect.provide(screeningLayer)),
  );

  it.effect("a risky verdict survives the managed-access rewrite", () =>
    Effect.gen(function* () {
      const { service, sql, grant } = yield* activeApproval;
      yield* service.access.mutateGrant({
        grantId: grant.grant_id,
        expectedGeneration: 1,
        action: "revoke",
        now: approvedAt,
      });
      const risky = yield* service.request(screened("risky", "risky"));
      expect(risky).toMatchObject({
        status: "held",
        category: "risky",
        reason: reasonFor("risky"),
      });
      expect(
        yield* sql`SELECT reason FROM jones_remote_admission_blocked_marks WHERE admission_id=${risky.id}`,
      ).toEqual([{ reason: "access_revoked" }]);
      const standard = yield* service.request(screened("standard", "pass"));
      expect(standard).toMatchObject({ status: "held", category: "out_of_scope" });

      // An earlier receiver rewrote the category too; the stored verdict still decides.
      const failed = yield* service.request(screened("failed", "failed"));
      for (const { id } of [risky, failed])
        yield* sql`UPDATE jones_remote_admissions SET category='out_of_scope' WHERE id=${id}`;
      expect(yield* service.access.ownerOnly((yield* service.get(risky.id))!)).toBe("risky");
      expect(yield* service.access.ownerOnly((yield* service.get(failed.id))!)).toBe("unscreened");
      expect(yield* service.access.ownerOnly(standard)).toBeNull();
      expect(
        (yield* service
          .resolve({ ...risky, decision: "approve", principal: owner, durationSeconds: 3600 })
          .pipe(Effect.flip))._tag,
      ).toBe("ReceiverAccessGrantIneligible");
    }).pipe(Effect.provide(screeningLayer)),
  );

  it.effect("extending or restoring a timed approval does not start covering risky requests", () =>
    Effect.gen(function* () {
      const { service, grant } = yield* activeApproval;
      const mutate = (action: "update" | "revoke", expectedGeneration: number) =>
        service.access.mutateGrant({
          grantId: grant.grant_id,
          expectedGeneration,
          action,
          ...(action === "update" ? { durationSeconds: 604800 } : {}),
          now: approvedAt,
        });
      const waiting = yield* service.request(screened("waiting", "risky"));
      yield* mutate("update", 1);
      expect((yield* service.request(screened("after-update", "risky"))).status).toBe("held");
      yield* mutate("revoke", 2);
      yield* service.access.restore({
        predecessorId: grant.grant_id,
        expectedGeneration: 3,
        commandKey: "restore",
        durationSeconds: 86400,
        binding,
        now: approvedAt,
        authorize: () => Effect.succeed(true),
      });
      expect((yield* service.request(screened("after-restore", "risky"))).status).toBe("held");
      expect((yield* service.get(waiting.id))?.status).toBe("held");
      expect((yield* service.request(screened("standard", "out_of_scope"))).status).toBe(
        "approved",
      );
    }).pipe(Effect.provide(screeningLayer)),
  );

  it.effect.each([
    { verdict: "risky", kept: { category: "risky", reason: reasonFor("risky") } },
    { verdict: "failed", kept: { category: "evaluation_unavailable" } },
  ] as const)(
    "after a timed approval ended, a $verdict request asks with its own reason and is approved alone",
    ({ verdict, kept }) =>
      Effect.gen(function* () {
        const { service, sql, grant, claim, blocked } = yield* screeningApprovedAt(longAgo);
        const held = yield* service.request(screened("first", verdict));
        expect(held).toMatchObject({ status: "held", ...kept });
        expect(held.reason).not.toBe(TIMED_APPROVAL_ENDED_REASON);
        expect(yield* service.request(screened("first", verdict))).toEqual(held);
        expect(yield* blocked()).toEqual([]);
        expect(yield* sql`SELECT * FROM jones_remote_admission_blocked_events`).toEqual([]);

        expect(
          (yield* service
            .resolve({ ...held, decision: "approve", principal: owner, durationSeconds: 3600 })
            .pipe(Effect.flip))._tag,
        ).toBe("ReceiverAccessGrantIneligible");
        const other = yield* service.request(screened("other", verdict));
        const approved = yield* service.resolve({ ...held, decision: "approve", principal: owner });
        expect((yield* claim(approved)).claimed).toBe(true);
        expect((yield* claim(approved)).claimed).toBe(false);
        expect((yield* service.get(other.id))?.status).toBe("held");
        expect(yield* service.access.listGrants()).toEqual([grant]);
        expect(yield* blocked()).toEqual([]);
      }).pipe(Effect.provide(screeningLayer)),
  );

  it.effect.each(["pass", "out_of_scope"] as const)(
    "after a timed approval ended, a standard request (%s) says so and may be approved for a period",
    (verdict) =>
      Effect.gen(function* () {
        const { service, claim, blocked } = yield* screeningApprovedAt(longAgo);
        const asks = {
          status: "held",
          category: "out_of_scope",
          reason: TIMED_APPROVAL_ENDED_REASON,
        };
        const once = yield* service.request(screened("once", verdict));
        expect(once).toMatchObject(asks);
        expect(yield* service.request(screened("once", verdict))).toEqual(once);
        const approved = yield* service.resolve({ ...once, decision: "approve", principal: owner });
        expect((yield* claim(approved)).claimed).toBe(true);

        const timed = yield* service.request(screened("timed", verdict));
        expect(timed).toMatchObject(asks);
        const renewed = yield* service.resolve({
          ...timed,
          decision: "approve",
          principal: owner,
          durationSeconds: 3600,
        });
        expect((yield* claim(renewed)).claimed).toBe(true);
        const covered = yield* service.request(screened("covered", verdict));
        expect((yield* claim(covered)).claimed).toBe(true);
        expect(yield* blocked()).toEqual([]);
      }).pipe(Effect.provide(screeningLayer)),
  );

  it.effect("asks after a timed approval ended when this computer does not screen requests", () =>
    Effect.gen(function* () {
      const { service, blocked } = yield* screeningApprovedAt(longAgo);
      const unscreened = screened("unscreened", "pass");
      expect(
        yield* service.request({
          ...unscreened,
          envelope: {
            ...unscreened.envelope,
            receiverPolicy: { enabled: false, revision: "policy", modelSelection: null },
          },
        }),
      ).toMatchObject({ status: "held", reason: TIMED_APPROVAL_ENDED_REASON });
      expect(yield* blocked()).toEqual([]);
    }).pipe(Effect.provide(screeningLayer)),
  );

  it.effect("a queued request asks when its timed approval ends before dispatch", () =>
    Effect.gen(function* () {
      const { service, claim, blocked } = yield* screeningApprovedAt("1970-01-01T00:00:00.000Z");
      const queued = yield* service.request(screened("queued", "pass"));
      expect(queued.status).toBe("passed");
      yield* TestClock.adjust("2 days");
      const late = yield* claim(queued);
      expect(late).toMatchObject({
        claimed: false,
        record: { status: "held", reason: TIMED_APPROVAL_ENDED_REASON },
      });
      expect(yield* blocked()).toEqual([]);
      const approved = yield* service.resolve({ ...queued, decision: "approve", principal: owner });
      expect((yield* claim(approved)).claimed).toBe(true);
    }).pipe(Effect.provide(screeningLayer)),
  );

  it.effect.each([
    { when: "after", revokedAt: "1969-12-01T12:00:00.000Z", asks: false },
    { when: "at the same time as", revokedAt: longAgo, asks: false },
    { when: "before", revokedAt: "1969-11-15T00:00:00.000Z", asks: true },
  ])(
    "with access revoked $when the ended approval was given, asking again is $asks",
    ({ revokedAt, asks }) =>
      Effect.gen(function* () {
        const { service, sql, blocked } = yield* screeningApprovedAt(longAgo);
        const revoked = yield* sql.withTransaction(
          service.access.createGrantInTransaction({
            admissionId: "revoked",
            binding,
            durationSeconds: 604800,
            now: "1969-11-14T00:00:00.000Z",
          }),
        );
        yield* service.access.mutateGrant({
          grantId: revoked.grant_id,
          expectedGeneration: 1,
          action: "revoke",
          now: revokedAt,
        });
        const risky = yield* service.request(screened("risky", "risky"));
        const standard = yield* service.request(screened("standard", "pass"));
        expect([risky.status, standard.status]).toEqual(["held", "held"]);
        const marks = yield* blocked();
        expect(new Map(marks.map((mark) => [mark.admission_id, mark.reason]))).toEqual(
          new Map(asks ? [] : [risky, standard].map(({ id }) => [id, "access_revoked"])),
        );
      }).pipe(Effect.provide(screeningLayer)),
  );

  it.effect("an ended approval that never covered the request's mode still blocks it", () =>
    Effect.gen(function* () {
      const { service, blocked } = yield* screeningApprovedAt(longAgo, {
        ...binding,
        runtimeMode: "approval-required",
      });
      const wider = yield* service.request(screened("wider", "pass"));
      expect(yield* blocked()).toEqual([{ admission_id: wider.id, reason: "mode_exceeds" }]);
    }).pipe(Effect.provide(screeningLayer)),
  );
});
