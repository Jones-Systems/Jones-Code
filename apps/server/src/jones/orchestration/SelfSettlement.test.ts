import { describe, assert, it } from "@effect/vitest";
import {
  CommandId,
  ProviderSessionId,
  CheckpointScopeId,
  RunAttemptId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Fixture from "../threadResultDependencies/testkit.ts";
import { terminalDisposition } from "./SelfSettlement.ts";
import { canSettleWaitingRun, type WaitingRunStopEvidence } from "./WaitingRunSettlement.ts";

const decodePullRequestLink = Schema.decodeEffect(ThreadPullRequestLink);
it.effect(
  "keeps checkpoint work separate and preserves upstream automatic-followup, user-work and watch guards",
  () =>
    Effect.gen(function* () {
      const f = yield* Fixture.seed;
      const original = {
        ...f.receiverRun,
        status: "completed" as const,
        completedAt: Fixture.time,
      };
      const thread = {
        ...f.receiver,
        selfSettlement: {
          commandId: CommandId.make("self-intent"),
          runId: original.id,
          providerSessionId: ProviderSessionId.make("native-session"),
          mcpCredentialId: "mcp-credential",
          providerInstanceId: f.receiver.providerInstanceId,
        },
      };
      const projection = { thread, runs: [original], messages: [], runtimeRequests: [] };
      const decide = (
        value: Parameters<typeof terminalDisposition>[0]["projection"] = projection,
      ) =>
        terminalDisposition({
          projection: value,
          acceptedAt: Fixture.time,
          duties: { outgoing: 0, owed: 0 },
        });
      assert.equal(decide(), "settle");
      assert.equal(
        terminalDisposition({
          projection,
          acceptedAt: Fixture.time,
          duties: { outgoing: 0, owed: 0 },
          usageLimitRecoveryReason: "unknown_reset",
        }),
        "hold",
      );
      assert.equal(decide({ ...projection, runs: [{ ...original, status: "waiting" }] }), "ignore");
      const following = f.run("automatic-following", f.receiver.id, "queued", 2);
      const wake = {
        ...f.message(following.userMessageId, following),
        notification: {
          source: { kind: "monitor" as const },
          outcome: "completed" as const,
          summary: "Automatic wake",
        },
      };
      const withWake = { ...projection, runs: [original, following], messages: [wake] };
      assert.equal(decide(withWake), "settle");
      assert.equal(
        decide({ ...withWake, runs: [original, { ...following, status: "running" }] }),
        "ignore",
      );
      assert.equal(
        decide({ ...withWake, runs: [original, { ...following, status: "completed" }] }),
        "settle",
      );
      assert.equal(
        decide({ ...withWake, messages: [f.message(following.userMessageId, following)] }),
        "cancel",
      );
      assert.equal(
        terminalDisposition({
          projection,
          acceptedAt: Fixture.time,
          duties: { outgoing: 1, owed: 0 },
        }),
        "cancel",
      );
      const watch = yield* decodePullRequestLink({
        host: "github",
        repository: "owner/repo",
        number: 1,
        url: "https://github.com/owner/repo/pull/1",
        source: "manual",
        linkedAt: DateTime.formatIso(Fixture.time),
        snapshot: null,
        stack: null,
        watch: {
          startedAt: DateTime.formatIso(Fixture.time),
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: DateTime.formatIso(Fixture.time),
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        },
      });
      assert.equal(
        decide({ ...projection, thread: { ...thread, pullRequests: [watch] } }),
        "cancel",
      );
    }).pipe(Effect.provide(Fixture.layer)),
);

describe("waiting run settlement", () => {
  const runId = RunId.make("waiting-run");
  const attemptId = RunAttemptId.make("ended-attempt");
  const fixture = {
    run: { id: runId, activeAttemptId: attemptId, status: "waiting" as const },
    attempt: { id: attemptId, runId, status: "completed" as const },
    providerTurn: { runAttemptId: attemptId, status: "completed" as const },
    checkpointEffects: [],
    evidence: "persisted_terminal" as WaitingRunStopEvidence | undefined,
  };

  it.each(["persisted_terminal", "absent_session", "adapter_confirmed"] as const)(
    "waiting finalization accepts positive %s evidence after the attempt ends",
    (evidence) =>
      assert.isTrue(
        canSettleWaitingRun({
          ...fixture,
          evidence,
          providerTurn: {
            ...fixture.providerTurn,
            status: evidence === "persisted_terminal" ? "completed" : "running",
          },
        }),
      ),
  );

  it("waiting finalization rejects unknown evidence, live attempts, and stale ownership", () => {
    assert.isFalse(canSettleWaitingRun({ ...fixture, evidence: undefined }));
    for (const status of ["pending", "running"] as const) {
      assert.isFalse(canSettleWaitingRun({ ...fixture, attempt: { ...fixture.attempt, status } }));
      assert.isFalse(
        canSettleWaitingRun({ ...fixture, providerTurn: { ...fixture.providerTurn, status } }),
      );
    }
    assert.isFalse(
      canSettleWaitingRun({
        ...fixture,
        run: { ...fixture.run, activeAttemptId: RunAttemptId.make("new-attempt") },
      }),
    );
    assert.isFalse(
      canSettleWaitingRun({
        ...fixture,
        providerTurn: { ...fixture.providerTurn, runAttemptId: RunAttemptId.make("old-attempt") },
      }),
    );
    assert.isFalse(
      canSettleWaitingRun({
        ...fixture,
        attempt: { ...fixture.attempt, runId: RunId.make("other-run") },
      }),
    );
  });

  it("waiting finalization protects live capture and ignores settled or other-run capture", () => {
    const request = {
      type: "checkpoint.capture" as const,
      runId,
      scopeId: CheckpointScopeId.make("scope"),
    };
    for (const status of ["pending", "running"] as const) {
      assert.isFalse(canSettleWaitingRun({ ...fixture, checkpointEffects: [{ request, status }] }));
      assert.isTrue(
        canSettleWaitingRun({
          ...fixture,
          checkpointEffects: [{ request: { ...request, runId: RunId.make("other-run") }, status }],
        }),
      );
    }
    for (const status of ["succeeded", "failed", "cancelled"] as const) {
      assert.isTrue(canSettleWaitingRun({ ...fixture, checkpointEffects: [{ request, status }] }));
    }
  });
});
