import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type { RemoteAdmissionEnvelope } from "@t3tools/contracts/jones/remoteAdmission";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import admissionMigration from "../persistence/Migrations/116_JonesRemoteAdmission.ts";
import reviewMigration from "../persistence/Migrations/157_JonesRemoteAdmissionReview.ts";
import * as Admission from "./RemoteAdmission.ts";
import type { AccessBinding } from "./ReceiverAccess.ts";

const memory = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* admissionMigration;
    yield* reviewMigration;
  }),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

type Verdict = "pass" | "out_of_scope" | "risky" | "malicious" | "failed";
const reasonFor = (verdict: Verdict) => `Synthetic ${verdict} finding.`;
/** Each request names the verdict its screening returns. */
const testLayer = Admission.layerWithEvaluator((envelope) => {
  const { verdict } = envelope.payload as { verdict: Verdict };
  if (verdict === "failed") return Effect.fail("synthetic evaluator failure");
  return Effect.succeed({
    verdict: verdict === "pass" ? "pass" : "hold",
    category: verdict === "pass" ? "none" : verdict,
    reason: reasonFor(verdict),
  });
}).pipe(Layer.provideMerge(memory));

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
const policy = {
  enabled: true,
  revision: "policy",
  modelSelection: { instanceId: ProviderInstanceId.make("synthetic"), model: "synthetic" },
};
const envelope: RemoteAdmissionEnvelope = {
  identity: { clientId: "session", linkId: "link" },
  operation: "t3_thread_send",
  payload: {},
  target: {
    projectId: "project",
    threadId: "destination",
    runtimeMode: "full-access",
    interactionMode: "default",
  },
  receiverPolicy: policy,
};
const request = (id: string, verdict: Verdict) => ({
  idempotencyKey: id,
  envelope: { ...envelope, payload: { verdict } },
  accessBinding: binding,
});
const owner = { kind: "human-owner", subject: "owner" } as const;
const now = "2099-01-01T00:00:00.000Z";
const setup = Effect.gen(function* () {
  const service = yield* Admission.RemoteAdmission;
  const sql = yield* SqlClient.SqlClient;
  const grant = yield* sql.withTransaction(
    service.access.createGrantInTransaction({
      admissionId: "establish",
      binding,
      durationSeconds: 86400,
      now,
    }),
  );
  const claim = (record: { readonly id: string; readonly bindingDigest: string }) =>
    service.claimDispatch({
      ...record,
      commandId: `command-${record.id}`,
      currentPolicy: policy,
    });
  return { service, sql, grant, claim };
});

it.effect("an active timed approval covers standard requests but never a risky one", () =>
  Effect.gen(function* () {
    const { service, sql, grant, claim } = yield* setup;
    const passed = yield* service.request(request("passed", "pass"));
    const covered = yield* service.request(request("covered", "out_of_scope"));
    expect([passed.status, covered.status]).toEqual(["passed", "approved"]);
    expect((yield* claim(passed)).claimed).toBe(true);
    expect((yield* claim(covered)).claimed).toBe(true);

    const risky = yield* service.request(request("risky", "risky"));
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
    expect((yield* service.request(request("risky", "risky"))).status).toBe("held");
    expect(yield* service.access.getGrant(grant.grant_id)).toEqual(grant);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("failed screening under an active timed approval waits for the owner", () =>
  Effect.gen(function* () {
    const { service } = yield* setup;
    expect(yield* service.request(request("failed", "failed"))).toMatchObject({
      status: "held",
      category: "evaluation_unavailable",
    });
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "approving one risky request dispatches it alone and leaves the timed approval as is",
  () =>
    Effect.gen(function* () {
      const { service, grant, claim } = yield* setup;
      const first = yield* service.request(request("first", "risky"));
      const second = yield* service.request(request("second", "risky"));
      const approved = yield* service.resolve({ ...first, decision: "approve", principal: owner });
      expect((yield* claim(approved)).claimed).toBe(true);
      // The same claim again is a replay, not a second dispatch.
      expect((yield* claim(approved)).claimed).toBe(false);
      expect((yield* service.get(second.id))?.status).toBe("held");
      expect((yield* service.request(request("third", "risky"))).status).toBe("held");
      expect(yield* service.access.listGrants()).toEqual([grant]);
      const standard = yield* service.request(request("standard", "out_of_scope"));
      expect(standard.status).toBe("approved");
      expect((yield* claim(standard)).claimed).toBe(true);
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["risky", "malicious", "failed"] as const)(
  "refuses a duration on a %s request without any effect",
  (verdict) =>
    Effect.gen(function* () {
      const { service, sql, grant } = yield* setup;
      const held = yield* service.request(request("held", verdict));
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
    }).pipe(Effect.provide(testLayer)),
);

it.effect("a risky request already approved by a lease goes back to the owner at dispatch", () =>
  Effect.gen(function* () {
    const { service, sql, grant, claim } = yield* setup;
    const held = yield* service.request(request("queued", "risky"));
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
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a risky verdict survives the managed-access rewrite", () =>
  Effect.gen(function* () {
    const { service, sql, grant } = yield* setup;
    yield* service.access.mutateGrant({
      grantId: grant.grant_id,
      expectedGeneration: 1,
      action: "revoke",
      now,
    });
    const risky = yield* service.request(request("risky", "risky"));
    expect(risky).toMatchObject({ status: "held", category: "risky", reason: reasonFor("risky") });
    expect(
      yield* sql`SELECT reason FROM jones_remote_admission_blocked_marks WHERE admission_id=${risky.id}`,
    ).toEqual([{ reason: "access_revoked" }]);
    const standard = yield* service.request(request("standard", "pass"));
    expect(standard).toMatchObject({ status: "held", category: "out_of_scope" });

    // An earlier receiver rewrote the category too; the stored verdict still decides.
    const failed = yield* service.request(request("failed", "failed"));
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
  }).pipe(Effect.provide(testLayer)),
);

it.effect("extending or restoring a timed approval does not start covering risky requests", () =>
  Effect.gen(function* () {
    const { service, grant } = yield* setup;
    const mutate = (action: "update" | "revoke", expectedGeneration: number) =>
      service.access.mutateGrant({
        grantId: grant.grant_id,
        expectedGeneration,
        action,
        ...(action === "update" ? { durationSeconds: 604800 } : {}),
        now,
      });
    const waiting = yield* service.request(request("waiting", "risky"));
    yield* mutate("update", 1);
    expect((yield* service.request(request("after-update", "risky"))).status).toBe("held");
    yield* mutate("revoke", 2);
    yield* service.access.restore({
      predecessorId: grant.grant_id,
      expectedGeneration: 3,
      commandKey: "restore",
      durationSeconds: 86400,
      binding,
      now,
      authorize: () => Effect.succeed(true),
    });
    expect((yield* service.request(request("after-restore", "risky"))).status).toBe("held");
    expect((yield* service.get(waiting.id))?.status).toBe("held");
    expect((yield* service.request(request("standard", "out_of_scope"))).status).toBe("approved");
  }).pipe(Effect.provide(testLayer)),
);
