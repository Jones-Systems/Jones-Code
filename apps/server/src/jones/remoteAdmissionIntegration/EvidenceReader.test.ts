import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RemoteAdmissionRecord } from "@t3tools/contracts/jones/remoteAdmission";
import * as Effect from "effect/Effect";
import type { Caller } from "../../mcp/threadAccess.ts";
import { claimForCaller } from "../linkedThreads/launch.ts";
import { classifyLaunchEvidence, recoveryIdentities } from "./LaunchRecovery.ts";
import {
  p1Scope,
  p1Services,
  receiverP1Layer,
  writeP1Creation,
  writeP1Rejection,
  type P1CreationOptions,
} from "./receiverP1.testkit.ts";

const launch = { clientRequestId: "provenance-launch", scratch: true, message: "Synthetic work" };
const ids = recoveryIdentities("remote", launch.clientRequestId);
const delegation = { environmentId: "sender", threadId: "origin", title: "Origin thread" };
const stamped = { linkOrigin: { sessionId: "remote", label: "Synthetic peer" } };
const target = () => Effect.succeed({ receiverResolvedTarget: "synthetic" });

const heldLaunch = Effect.gen(function* () {
  const { intake } = yield* p1Services;
  intake.register("t3_thread_launch", () => Effect.die("held launch must not run"), target);
  yield* intake.invoke("t3_thread_launch", launch, p1Scope).pipe(Effect.asVoid, Effect.flip);
  return (yield* intake.snapshot()).pending[0]!;
});
// The reader works from the stored request, so a variant request is an in-memory edit of it.
const withParams = (record: RemoteAdmissionRecord, params: Record<string, unknown>) => {
  const payload = record.envelope.payload as { params: Record<string, unknown> };
  return {
    ...record,
    envelope: {
      ...record.envelope,
      payload: { ...payload, params: { ...payload.params, ...params } },
    },
  } as RemoteAdmissionRecord;
};
const classify = (record: RemoteAdmissionRecord) =>
  Effect.gen(function* () {
    const { evidence } = yield* p1Services;
    return classifyLaunchEvidence(yield* evidence.read(record));
  });
const created = (options: P1CreationOptions) =>
  Effect.gen(function* () {
    const { sql } = yield* p1Services;
    const record = yield* heldLaunch;
    yield* writeP1Creation(sql, ids.hashed, "receiver-project", options);
    return record;
  });

it.effect(
  "a real delegated launch writes no navigation link and is attributed by its server-stamped birth",
  () =>
    Effect.gen(function* () {
      const { sql } = yield* p1Services;
      const record = yield* created({
        link: false,
        birth: { ...stamped, delegatedFrom: delegation },
      });
      // The launch path itself records no link for a delegated caller, so an absent row is neutral.
      const claimed = yield* claimForCaller(
        { scope: p1Scope } as unknown as Caller,
        ThreadId.make(ids.hashed),
        ids.hashed,
        true,
      );
      expect(claimed).toBeUndefined();
      expect(yield* sql`SELECT * FROM jones_thread_links`).toEqual([]);
      const proof = yield* classify(withParams(record, { delegatedFrom: delegation }));
      expect(proof.evidence.contradictions).toEqual([]);
      expect(proof.result).toMatchObject({ outcome: "created", threadId: ids.hashed });
    }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect(
  "an unrecorded best-effort navigation link does not fail an otherwise stamped launch",
  () =>
    Effect.gen(function* () {
      const record = yield* created({ link: false, birth: stamped });
      expect((yield* classify(record)).result.outcome).toBe("created");
    }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("a matching navigation link corroborates and never contradicts the stamped birth", () =>
  Effect.gen(function* () {
    const record = yield* created({ birth: stamped });
    const proof = yield* classify(record);
    expect(proof.result.outcome).toBe("created");
    expect(proof.evidence.contradictions).toEqual([]);
  }).pipe(Effect.provide(receiverP1Layer)),
);

const conflictingLinks: ReadonlyArray<{
  readonly name: string;
  readonly link: NonNullable<P1CreationOptions["link"]>;
}> = [
  { name: "another session", link: { assertedBy: "link:another" } },
  { name: "another origin thread", link: { fromThreadId: "other-origin" } },
  { name: "another origin environment", link: { fromEnvironmentId: "other-sender" } },
  { name: "another receiver environment", link: { toEnvironmentId: "other-receiver" } },
];
it.effect.each(conflictingLinks)(
  "a conflicting navigation link from $name fails attribution",
  ({ link }) =>
    Effect.gen(function* () {
      const record = yield* created({ birth: stamped, link });
      const proof = yield* classify(record);
      expect(proof.result.outcome).toBe("unknown");
      expect(proof.evidence.contradictions).toContain("invalid_receipt");
    }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("an older birth with no stamped session is attributed only by its exact link", () =>
  Effect.gen(function* () {
    const withLink = yield* created({});
    expect((yield* classify(withLink)).result.outcome).toBe("created");
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("an older birth with neither a stamped session nor a link is unattributable", () =>
  Effect.gen(function* () {
    const record = yield* created({ link: false });
    const proof = yield* classify(record);
    expect(proof.result.outcome).toBe("unknown");
    expect(proof.evidence.contradictions).toContain("invalid_receipt");
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("an older delegated birth cannot be attributed by a link alone", () =>
  Effect.gen(function* () {
    const record = yield* created({ birth: { delegatedFrom: delegation } });
    const proof = yield* classify(withParams(record, { delegatedFrom: delegation }));
    expect(proof.result.outcome).toBe("unknown");
    expect(proof.evidence.contradictions).toContain("invalid_receipt");
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect.each([
  { ...delegation, threadId: "other-thread" },
  { ...delegation, environmentId: "other-environment" },
])("matching request and birth still require the authenticated peer origin", (claim) =>
  Effect.gen(function* () {
    const record = yield* created({ link: false, birth: { ...stamped, delegatedFrom: claim } });
    const proof = yield* classify(withParams(record, { delegatedFrom: claim }));
    expect(proof.result.outcome).toBe("unknown");
    expect(proof.evidence.contradictions).toContain("invalid_receipt");
  }).pipe(Effect.provide(receiverP1Layer)),
);

const asymmetric: ReadonlyArray<{
  readonly name: string;
  readonly birth: Record<string, unknown>;
  readonly params: Record<string, unknown>;
}> = [
  {
    name: "a claimed delegation the birth lacks",
    birth: {},
    params: { delegatedFrom: delegation },
  },
  {
    name: "a birth delegation the request never claimed",
    birth: { delegatedFrom: delegation },
    params: {},
  },
  {
    name: "a different delegated thread",
    birth: { delegatedFrom: { ...delegation, threadId: "someone-elses" } },
    params: { delegatedFrom: delegation },
  },
  {
    name: "a different delegated environment",
    birth: { delegatedFrom: { ...delegation, environmentId: "elsewhere" } },
    params: { delegatedFrom: delegation },
  },
  {
    name: "an unreadable claimed delegation",
    birth: { delegatedFrom: delegation },
    params: { delegatedFrom: "origin" },
  },
];
it.effect.each(asymmetric)("delegation symmetry rejects $name", ({ birth, params }) =>
  Effect.gen(function* () {
    const record = yield* created({ birth: { ...stamped, ...birth } });
    const proof = yield* classify(withParams(record, params));
    expect(proof.result.outcome).toBe("unknown");
    expect(proof.evidence.contradictions).toContain("invalid_receipt");
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("another session's stamp on the birth or the shell fails attribution", () =>
  Effect.gen(function* () {
    const { sql } = yield* p1Services;
    const record = yield* created({ birth: { linkOrigin: { sessionId: "intruder", label: "x" } } });
    expect((yield* classify(record)).evidence.contradictions).toContain("invalid_receipt");
    yield* sql`DELETE FROM orchestration_events`;
    yield* sql`DELETE FROM orchestration_command_receipts`;
    yield* sql`DELETE FROM synthetic_receiver_shells`;
    yield* sql`DELETE FROM jones_thread_links`;
    yield* writeP1Creation(sql, ids.hashed, "receiver-project", {
      birth: stamped,
      shellSession: "intruder",
    });
    expect((yield* classify(record)).evidence.contradictions).toContain("invalid_receipt");
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("a rejected creation needs neither a birth nor a link to be a clean refusal", () =>
  Effect.gen(function* () {
    const { sql } = yield* p1Services;
    const record = yield* heldLaunch;
    yield* writeP1Rejection(sql, ids.hashed);
    const proof = yield* classify(record);
    expect(proof.evidence.contradictions).toEqual([]);
    expect(proof.result).toMatchObject({
      outcome: "refused",
      reasonCode: "creation_rejected",
      threadId: null,
      stages: { creation: "refused" },
    });
    // A rejection that nevertheless has an effect is still contradictory.
    yield* sql`INSERT INTO synthetic_receiver_shells VALUES(${ids.hashed},${JSON.stringify({
      id: ids.hashed,
      projectId: "receiver-project",
      deletedAt: null,
      linkOrigin: { sessionId: "remote", label: "Synthetic peer" },
    })})`;
    const contradicted = yield* classify(record);
    expect(contradicted.result.outcome).toBe("unknown");
    expect(contradicted.evidence.contradictions).toContain("rejected_creation_with_effect");
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect(
  "a combined create-and-prompt launch reports its prompt as accepted, not unconfirmed",
  () =>
    Effect.gen(function* () {
      const { sql } = yield* p1Services;
      const record = yield* created({ birth: stamped, prompt: true });
      expect((yield* classify(record)).result.stages.initialMessage).toBe("accepted");
      // Without recorded prompt events the same request leaves its prompt unconfirmed.
      yield* sql`DELETE FROM orchestration_events WHERE event_type IN ('message.updated','run.created')`;
      expect((yield* classify(record)).result.stages.initialMessage).toBe("unconfirmed");
    }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("a prompt recorded past the accepted creation span is not counted", () =>
  Effect.gen(function* () {
    const { sql } = yield* p1Services;
    const record = yield* created({ birth: stamped, prompt: true });
    yield* sql`UPDATE orchestration_command_receipts SET result_sequence=(
      SELECT min(sequence) FROM orchestration_events WHERE command_id=${ids.hashed})`;
    expect((yield* classify(record)).result.stages.initialMessage).toBe("unconfirmed");
  }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect(
  "policy-off observation applies the same birth provenance without a request payload",
  () =>
    Effect.gen(function* () {
      const { sql, protocol } = yield* p1Services;
      yield* writeP1Creation(sql, ids.hashed, "receiver-project", { birth: stamped, link: false });
      const observe = () =>
        protocol
          .observe(p1Scope, { clientRequestId: launch.clientRequestId })
          .pipe(Effect.map((observed) => observed.result));
      expect(yield* observe()).toMatchObject({
        outcome: "created",
        threadId: ids.hashed,
        stages: { initialMessage: "none" },
      });
      yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.linkOrigin.sessionId','intruder')`;
      expect((yield* observe())?.outcome).toBe("unknown");
      // A matching stamp with a conflicting retained link still fails.
      yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.linkOrigin.sessionId','remote')`;
      yield* sql`INSERT INTO jones_thread_links VALUES(${ids.hashed},'launch','sender','origin','receiver',${ids.hashed},'link:another')`;
      expect((yield* observe())?.outcome).toBe("unknown");
      yield* sql`UPDATE jones_thread_links SET asserted_by='link:remote',to_environment_id='other-receiver'`;
      expect((yield* observe())?.outcome).toBe("unknown");
      yield* sql`UPDATE jones_thread_links SET to_environment_id='receiver'`;
      expect((yield* observe())?.outcome).toBe("created");
    }).pipe(Effect.provide(receiverP1Layer)),
);

it.effect("policy-off observation leaves a pruned combined launch's prompt unconfirmed", () =>
  Effect.gen(function* () {
    const { sql, protocol } = yield* p1Services;
    yield* writeP1Creation(sql, ids.hashed, "receiver-project", { birth: stamped, prompt: true });
    const observe = () => protocol.observe(p1Scope, { clientRequestId: launch.clientRequestId });
    const observed = yield* observe();
    expect(observed.result).toMatchObject({
      outcome: "created",
      stages: { initialMessage: "accepted" },
    });
    yield* sql`DELETE FROM orchestration_events WHERE command_id=${ids.hashed} AND event_type!='thread.created'`;
    expect((yield* observe()).result).toMatchObject({
      outcome: "created",
      stages: { initialMessage: "unconfirmed" },
    });
  }).pipe(Effect.provide(receiverP1Layer)),
);
