import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  EnvironmentId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ERROR_DESK_ROUTE,
  ERROR_DESK_SUPERWHISPER_ROUTE,
  type ErrorDeskRequest,
  type ErrorDeskResponse,
  type SuperwhisperLossReport,
} from "@t3tools/contracts/jones/errorDesk";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  CodexAccountVerificationError,
  CodexPreDispatchError,
} from "@t3tools/provider-core/server/jones/startRefusal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Command from "effect/cli/Command";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestConsole from "effect/testing/TestConsole";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { layerAuthenticatedAuth } from "../../auth/http.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { layerEnvironmentAuth } from "../../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  harness,
  providerTurn,
  readRun,
  record,
  seedThread,
  send,
  threadId,
} from "../orchestration/queuedRuns.testkit.ts";
import { pruneEventLogLikeUpstream } from "../persistence/prunedEventLog.testkit.ts";
import { makeRefusedStarts } from "../provider/RefusedStarts.ts";
import * as ErrorDesk from "./ErrorDesk.ts";
import { classifyStartFailure, safeDriver, type StartFailureFacts } from "./classifier.ts";
import { makeErrorsCommand } from "./cli.ts";
import * as ErrorDeskHttp from "./http.ts";
import { makePreparationFailureRecorder } from "./preparationFailures.ts";
import { redactSummary } from "./redaction.ts";
import { FAILED_START_SQL } from "./startCollector.ts";
import { makeStore, type RecordedOccurrence } from "./store.ts";

const environment = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
});
const layer = Layer.mergeAll(environment, ServerSettings.layerTest()).pipe(
  Layer.provideMerge(harness("error-desk")),
);

/** Each use is a new desk over the same database, as after a server restart. */
const withDesk = <A, E, R>(use: (desk: ErrorDesk.ErrorDesk["Service"]) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(ErrorDesk.ErrorDesk, use).pipe(Effect.provide(ErrorDesk.layer));
const collect = withDesk((desk) => desk.collect);
const ask = (request: ErrorDeskRequest) => withDesk((desk) => desk.handle(request));
const incidents = Effect.map(
  ask({ action: "list", includeDismissed: true, limit: 200 }),
  (response) => response.incidents!,
);

const ago = (minutes: number) =>
  Effect.map(DateTime.now, (now) => DateTime.subtract(now, { minutes }));

type Failure = Parameters<typeof makeProviderFailure>[0];

/** A run whose start failed `minutes` ago. The record is what the start service writes. */
const failStart = (
  name: string,
  failure: Failure,
  options: { readonly minutes?: number; readonly signal?: string } = {},
) =>
  Effect.gen(function* () {
    const { derive } = yield* IdAllocator.IdAllocatorV2;
    const at = yield* ago(options.minutes ?? 20);
    const run = yield* readRun((yield* send(name, "the owner")).id);
    const failed = { ...run, status: "failed" as const, completedAt: at };
    yield* record(
      [
        {
          type: "turn-item.updated",
          payload: {
            id: derive.runSignalTurnItem({
              runId: run.id,
              signal: options.signal ?? "provider-thread-load-failure",
            }),
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: run.ordinal * 100 + 50,
            status: "failed",
            title: "Provider could not start",
            startedAt: at,
            completedAt: at,
            updatedAt: at,
            type: "error",
            failure: makeProviderFailure(failure),
          },
        },
        { type: "run.updated", payload: failed },
      ],
      run.id,
    );
    return failed;
  });

const beginTurn = (runId: RunId, minutes: number, nativeId: string | null = "native-turn") =>
  Effect.gen(function* () {
    const at = yield* ago(minutes);
    const run = yield* readRun(runId);
    yield* record(
      [
        {
          type: "provider-turn.updated",
          payload: {
            ...providerTurn,
            id: ProviderTurnId.make(`turn:${runId}`),
            providerThreadId: run.providerThreadId!,
            nodeId: run.rootNodeId!,
            runAttemptId: run.activeAttemptId,
            nativeTurnRef:
              nativeId === null
                ? null
                : { driver: providerTurnDriver, nativeId, strength: "strong" as const },
            ordinal: run.ordinal,
            status: "running",
            startedAt: at,
            completedAt: null,
          },
        },
      ],
      runId,
    );
    return at;
  });
const providerTurnDriver = "codex" as NonNullable<typeof providerTurn.nativeTurnRef>["driver"];

const stale = { code: "runtime_use_workspace_replaced", class: "provider_error" } as const;

it.live("starts from now, then counts each failed start once across restarts", () =>
  Effect.gen(function* () {
    yield* seedThread();
    yield* failStart("before the desk", stale);
    yield* collect;
    yield* collect;
    assert.deepEqual(yield* incidents, []);

    const failed = yield* failStart("first", stale);
    yield* collect;
    yield* collect;
    // The run is saved again for another reason, as when a parent takes a result.
    yield* record([{ type: "run.updated", payload: failed }], failed.id);
    yield* collect;
    const [incident, ...rest] = yield* incidents;
    assert.deepEqual(rest, []);
    assert.deepInclude(incident!, {
      source: "thread_start",
      subsystem: "provider",
      stage: "provider_thread_load_failure",
      code: "runtime_use_workspace_replaced",
      driverOrPlatform: "codex",
      verdict: "fault",
      state: "recorded",
      occurrenceCount: 1,
    });
    const shown = yield* ask({ action: "show", incidentId: incident!.incidentId });
    assert.lengthOf(shown.occurrences!, 1);
    assert.deepInclude(shown.occurrences![0]!, {
      threadId,
      runId: failed.id,
      deliveryCertainty: "uncertain",
      summary: null,
    });

    // Replaying the log from the start adds nothing either.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE jones_error_desk_cursor SET last_sequence = ${
      (yield* sql<{ first: number }>`SELECT min(sequence) AS first FROM orchestration_events
        WHERE json_extract(payload_json, '$.id') = ${failed.id}`)[0]!.first
    }`;
    yield* collect;
    assert.equal((yield* incidents)[0]!.occurrenceCount, 1);
  }).pipe(Effect.provide(layer)),
);

it.live("waits for a retry, and a start that works within ten minutes is not recorded", () =>
  Effect.gen(function* () {
    yield* seedThread();
    yield* collect;
    yield* failStart("recovers", stale, { minutes: 30 });
    const retry = yield* send("retry", "the owner");
    const at = yield* beginTurn(retry.id, 25);
    yield* record(
      [{ type: "run.updated", payload: { ...retry, status: "running", startedAt: at } }],
      retry.id,
    );
    yield* collect;
    assert.deepEqual(yield* incidents, []);

    yield* record(
      [{ type: "run.updated", payload: { ...retry, status: "completed", completedAt: at } }],
      retry.id,
    );
    yield* failStart("too recent", stale, { minutes: 2 });
    yield* collect;
    assert.deepEqual(yield* incidents, []);
    assert.isAbove((yield* ask({ action: "status" })).status!.eventsBehind, 0);
  }).pipe(Effect.provide(layer)),
);

it.live("a retry that starts after the wait does not hide the fault", () =>
  Effect.gen(function* () {
    yield* seedThread();
    yield* collect;
    yield* failStart("fails", stale, { minutes: 30 });
    const late = yield* send("late", "the owner");
    const at = yield* beginTurn(late.id, 15);
    yield* record(
      [{ type: "run.updated", payload: { ...late, status: "running", startedAt: at } }],
      late.id,
    );
    yield* collect;
    assert.lengthOf(yield* incidents, 1);
  }).pipe(Effect.provide(layer)),
);

it.live("leaves out runs that began, holds, limits and stopped runs", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedThread();
    yield* collect;
    yield* failStart("held", { message: "Held." }, { signal: "provider-control-held" });
    yield* failStart("limited", { class: "usage_limit", message: "Limit." });
    const began = yield* failStart("began", stale);
    yield* beginTurn(began.id, 21);
    const stopped = yield* failStart("stopped", stale);
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'run_interrupt_request'
      WHERE run_id = ${stopped.id} AND type <> 'error'`;
    yield* collect;
    assert.deepEqual(yield* incidents, []);
  }).pipe(Effect.provide(layer)),
);

it.live("says a prompt was unsent only when a record proves it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedThread();
    yield* collect;
    // Codex had opened a turn but never confirmed it, so the prompt may have arrived.
    const unconfirmed = yield* failStart("unconfirmed", stale);
    yield* beginTurn(unconfirmed.id, 21, null);
    const refused = yield* failStart("refused", stale);
    yield* beginTurn(refused.id, 21);
    yield* makeRefusedStarts(sql).record(
      threadId,
      refused.id,
      refused.activeAttemptId ?? RunAttemptId.make("none"),
    );
    yield* collect;
    const [incident] = yield* incidents;
    const { occurrences } = yield* ask({ action: "show", incidentId: incident!.incidentId });
    assert.deepEqual(
      Object.fromEntries(occurrences!.map((row) => [row.runId, row.deliveryCertainty])),
      { [unconfirmed.id]: "uncertain", [refused.id]: "confirmed_unsent" },
    );
  }).pipe(Effect.provide(layer)),
);

it.live("names why a workspace could not be prepared, without the error's text", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const keep = makePreparationFailureRecorder(Option.some(sql));
    yield* seedThread();
    const cause = {
      _tag: "ThreadLaunchError",
      operation: "provision-worktree",
      cause: Object.assign(new Error("ENOENT: /home/jane/secret"), { code: "ENOENT" }),
    };
    // Nothing is kept until the desk records.
    yield* keep({ runId: RunId.make("early"), cause });
    yield* collect;
    const failed = yield* failStart(
      "prepares",
      {
        code: "workspace_preparation_failed",
        message: "/home/jane/secret",
        class: "validation_error",
      },
      // The cause is saved just before the failure, so the failure here is the later one.
      { minutes: 20 },
    );
    yield* keep({ runId: failed.id, cause });
    yield* sql`UPDATE jones_error_desk_preparations
      SET recorded_at = ${DateTime.formatIso(yield* ago(21))}`;
    assert.deepEqual(
      yield* sql`SELECT run_id, stage, cause_code FROM jones_error_desk_preparations`,
      [{ run_id: failed.id, stage: "provision-worktree", cause_code: "ENOENT" }],
    );
    yield* collect;
    const [incident] = yield* incidents;
    assert.deepInclude(incident!, {
      subsystem: "workspace",
      stage: "prepare_provision_worktree",
      code: "enoent",
      verdict: "fault",
    });
    const shown = yield* ask({ action: "show", incidentId: incident!.incidentId });
    assert.equal(shown.occurrences![0]!.deliveryCertainty, "confirmed_unsent");
    for (const table of ["incidents", "occurrences", "preparations"])
      assert.notInclude(
        JSON.stringify(yield* sql`SELECT * FROM ${sql(`jones_error_desk_${table}`)}`),
        "jane",
      );
  }).pipe(Effect.provide(layer)),
);

it.live("ignores errors from threads the desk started and from their children", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const desk = ThreadId.make("thread:desk");
    yield* seedThread({ id: desk });
    yield* seedThread({
      lineage: { parentThreadId: desk, relationshipToParent: "subagent", rootThreadId: desk },
    });
    yield* collect;
    const seed = yield* ask({ action: "report", requestId: "seed", summary: "A known fault" });
    yield* sql`INSERT INTO jones_error_desk_threads
      VALUES (${desk}, ${seed.incident!.incidentId}, '2027-01-01T00:00:00.000Z')`;
    yield* failStart("child of the desk", stale);
    yield* collect;
    assert.lengthOf(yield* incidents, 1);
    for (const reporter of [desk, threadId]) {
      const refused = yield* Effect.flip(
        ask({ action: "report", requestId: `from ${reporter}`, summary: "Me", threadId: reporter }),
      );
      assert.equal(refused._tag === "ErrorDeskRefused" && refused.code, "desk_thread");
    }
  }).pipe(Effect.provide(layer)),
);

it.live("a dropped connection becomes a fault on its third failed run", () =>
  Effect.gen(function* () {
    yield* seedThread();
    yield* collect;
    const verdicts = [];
    for (const name of ["one", "two", "three"]) {
      yield* failStart(name, { class: "transport_error", message: "socket hang up" });
      yield* collect;
      verdicts.push((yield* incidents)[0]!.verdict);
    }
    assert.deepEqual(verdicts, ["unknown", "unknown", "fault"]);
  }).pipe(Effect.provide(layer)),
);

it.live("turning the desk off forgets its place, and its own trouble only shows in status", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* seedThread();
    yield* collect;
    yield* settings.updateSettings({ errorDesk: { mode: "off" } });
    yield* collect;
    const refused = yield* Effect.flip(ask({ action: "report", requestId: "off", summary: "x" }));
    assert.equal(refused._tag === "ErrorDeskRefused" && refused.code, "recording_off");
    yield* failStart("while off", stale);
    yield* settings.updateSettings({ errorDesk: { mode: "record" } });
    yield* collect;
    yield* collect;
    assert.deepEqual(yield* incidents, []);

    yield* withDesk((desk) =>
      Effect.gen(function* () {
        yield* failStart("while broken", stale);
        yield* sql`ALTER TABLE jones_error_desk_occurrences RENAME TO hidden_occurrences`;
        yield* desk.collect;
        yield* sql`ALTER TABLE hidden_occurrences RENAME TO jones_error_desk_occurrences`;
        const { status } = yield* desk.handle({ action: "status" });
        assert.equal(status!.lastFailure?.reason, "database");
        assert.equal(status!.openIncidents, 0);
        yield* desk.collect;
        assert.equal((yield* desk.handle({ action: "status" })).status!.openIncidents, 1);
      }),
    );
  }).pipe(Effect.provide(layer)),
);

it.live("carries on past a pruned failure", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedThread();
    yield* collect;
    yield* failStart("pruned", stale);
    const kept = yield* failStart("kept", stale);
    const [{ first } = { first: 0 }] = yield* sql<{ first: number }>`
      SELECT min(sequence) AS first FROM orchestration_events
      WHERE json_extract(payload_json, '$.id') = ${kept.id}`;
    yield* pruneEventLogLikeUpstream(first - 1);
    yield* collect;
    const [incident] = yield* incidents;
    const shown = yield* ask({ action: "show", incidentId: incident!.incidentId });
    assert.deepEqual(
      shown.occurrences!.map((row) => row.runId),
      [kept.id],
    );
    assert.equal((yield* ask({ action: "status" })).status!.eventsBehind, 0);
  }).pipe(Effect.provide(layer)),
);

it.live("reads one failed start through indexes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${FAILED_START_SQL}`,
      ["run", "attempt", "a", "b"],
    );
    for (const { detail } of plan) assert.notMatch(detail, /^SCAN (?!CONSTANT)/);
  }).pipe(Effect.provide(layer)),
);

// Classifying one failed start

const nothing: StartFailureFacts = {
  itemId: null,
  failureClass: null,
  failureCode: null,
  message: null,
  asksForVerification: false,
  preparation: null,
};

/** The facts a start leaves behind: the check that stopped it and the failure saved with it. */
const saved = (
  signal: string | null,
  failure: Parameters<typeof makeProviderFailure>[0],
): StartFailureFacts => {
  const made = makeProviderFailure(failure);
  return {
    ...nothing,
    itemId:
      signal === null
        ? "turn-item:provider:codex:native-item:terminal-failure%3Aturn"
        : IdAllocator.derive.runSignalTurnItem({ runId: RunId.make("run:thread:a b:1"), signal }),
    failureClass: made.class,
    failureCode: made.code,
    message: made.message,
  };
};
const prepared = (stage: string, causeCode: string): StartFailureFacts => ({
  ...nothing,
  failureClass: "validation_error",
  failureCode: "workspace_preparation_failed",
  preparation: { stage, causeCode },
});

it.each([
  [
    "a host hold",
    saved("start-admission-refused", { message: "Provider start admission is held." }),
  ],
  ["a control hold", saved("provider-control-held", { class: "provider_error", message: "Held." })],
  ["a stopped preparation", prepared("provision-worktree", "cancelled")],
  ["a deleted thread", prepared("release-run", "thread_deleted_or_archived")],
  ["a missing checkout the thread asks about", saved(null, { code: "checkout_recovery_needed" })],
  ["background work", saved(null, { code: "background_work_running" })],
])("treats %s as expected", (_label, facts) => {
  expect(classifyStartFailure(facts).verdict).toBe("expected");
});

it.each([
  ["a usage limit", { class: "usage_limit", message: "Limit reached." }],
  ["a limit code", { code: "usageLimitExceeded" }],
  [
    "a spent subscription",
    {
      class: "provider_error",
      cause: {
        _tag: "ClaudeAgentSdkQueryRunnerError",
        method: "verifyAutoAllowance",
        cause: "exhausted",
      },
    },
  ],
] as const)("treats %s as a limit", (_label, failure) => {
  const facts = saved("provider-session-open-failure", failure);
  expect(classifyStartFailure(facts).verdict).toBe("limit");
});

it.each([
  ["a full disk", prepared("provision-worktree", "ENOSPC"), "enospc"],
  ["a full database", prepared("fail-run", "sqlite_13"), "sqlite_13"],
  [
    "a changed account",
    saved("provider-thread-load-failure", {
      cause: new CodexAccountVerificationError({ stage: "login", reason: "mismatch" }),
    }),
    "codex_account_mismatch",
  ],
  [
    "a sign-in",
    saved("provider-session-open-failure", {
      cause: { _tag: "AcpRequestError", code: -32000 },
      class: "provider_error",
      code: null,
    }),
    "provider_sign_in_needed",
  ],
  ["a verification link", { ...nothing, asksForVerification: true }, "account_verification_needed"],
] as const)("leaves %s to a person", (_label, facts, code) => {
  expect(classifyStartFailure(facts)).toMatchObject({ verdict: "needs_owner", code });
});

it("names listed software faults by stage and code", () => {
  expect(classifyStartFailure(prepared("provision-worktree", "checkout_stale"))).toEqual({
    verdict: "fault",
    stage: "prepare_provision_worktree",
    code: "checkout_stale",
  });
  // SQLITE_BUSY_SNAPSHOT is a kind of SQLITE_BUSY.
  expect(classifyStartFailure(prepared("create-thread", "sqlite_517"))).toMatchObject({
    verdict: "fault",
    code: "sqlite_5",
  });
  expect(
    classifyStartFailure(
      saved("provider-session-open-failure", {
        cause: new CodexPreDispatchError({ stage: "outgoing queue", reason: "deadline" }),
        class: "provider_error",
      }),
    ),
  ).toEqual({
    verdict: "fault",
    stage: "provider_session_open_failure",
    code: "codex_deadline_outgoing_queue",
  });
  expect(
    classifyStartFailure(
      saved("conversation-workspace-failure", { class: "provider_error", message: "Anything." }),
    ),
  ).toMatchObject({ verdict: "fault", code: "conversation_workspace_failure" });
  expect(
    classifyStartFailure(saved(null, { code: "runtime_use_workspace_replaced" })),
  ).toMatchObject({ verdict: "fault", code: "runtime_use_workspace_replaced" });
});

it("recognises a Claude refusal from the sentence a real failure saves", () => {
  const cause = {
    _tag: "ProviderAdapterTurnStartError",
    refusedBeforePrompt: true,
    cause: { _tag: "NativeSessionIdentityRejected", reason: "output_before_init" },
  };
  expect(classifyStartFailure(saved(null, { cause, class: "provider_error" }))).toMatchObject({
    verdict: "fault",
    code: "claude_output_before_init",
  });
});

it("keeps nothing of a code, stage, signal or driver it does not list", () => {
  const secret = "acct-jane-doe";
  const results = [
    classifyStartFailure(saved(null, { code: secret, message: secret })),
    classifyStartFailure(saved(secret, { class: "provider_error", message: secret })),
    classifyStartFailure(prepared(secret, secret)),
    classifyStartFailure({ ...nothing, failureClass: secret }),
    classifyStartFailure(nothing),
  ];
  for (const result of results) expect(result.verdict).toBe("unknown");
  expect(JSON.stringify(results)).not.toContain("jane");
  expect(results.map((result) => result.code)).toEqual([
    "unlisted_code",
    "unlisted_provider_error",
    "unlisted",
    "unlisted",
    "unlisted",
  ]);
  expect(safeDriver(secret)).toBe("other");
  expect(safeDriver("codex")).toBe("codex");
});

// Redacting reports

it.each([
  ["Opening /home/jane/work/plan.md froze", "Opening [path] froze"],
  ["~/notes and ../secret/file.txt vanished", "[path] and [path] vanished"],
  [String.raw`C:\Users\Jane\plan.txt is gone`, "[path] is gone"],
  ['Could not open "/Users/Jane Doe/My Plans/a.txt" today', "Could not open [path] today"],
  ["apps/web/src/main.tsx went blank", "[path] went blank"],
  ["Mail jane.doe@example.com failed", "Mail [address] failed"],
  ["See https://example.com/t/abc?key=1 now", "See [link] now"],
  ["Thread 0c05b9c3-f744-4eb1-b475-8ac67d91d9c1 hung", "Thread [id] hung"],
  ["token=abc123 was printed", "token=[REDACTED] was printed"],
  ["The sidebar\n  froze and/or blinked", "The sidebar froze [path] blinked"],
])("redacts %j", (input, expected) => {
  expect(redactSummary(input)).toBe(expected);
});

it("keeps ordinary words and shortens long text", () => {
  expect(redactSummary("Codex did not start after 3 tries.")).toBe(
    "Codex did not start after 3 tries.",
  );
  expect(redactSummary("slow start ".repeat(100)).length).toBeLessThanOrEqual(400);
});

// The store

const storedOccurrence = (operationId: string): RecordedOccurrence => ({
  source: "thread_start",
  subsystem: "workspace",
  stage: "prepare_create_thread",
  code: "sqlite_5",
  driverOrPlatform: "codex",
  verdict: "fault",
  operationId,
  environmentId: "env-1",
  installedVersion: "1.0.0",
  installedSha: null,
  deliveryCertainty: "confirmed_unsent",
  threadId: "thread",
  runId: operationId,
  summary: null,
  occurredAt: "2027-01-01T00:00:00.000Z",
});
const allIncidents = { includeDismissed: true, limit: 200 };

it.effect("1,000 concurrent repeats, each sent twice, make one incident", () =>
  Effect.gen(function* () {
    const store = makeStore(yield* SqlClient.SqlClient);
    const names = Array.from({ length: 1_000 }, (_, index) => `run-${index}`);
    yield* Effect.forEach([...names, ...names], (name) => store.record(storedOccurrence(name)), {
      concurrency: 16,
      discard: true,
    });
    const incidents = yield* store.list(allIncidents);
    assert.lengthOf(incidents, 1);
    assert.equal(incidents[0]!.occurrenceCount, 1_000);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("the fault decides the incident; the host, build, thread and time do not", () =>
  Effect.gen(function* () {
    const store = makeStore(yield* SqlClient.SqlClient);
    yield* store.record(storedOccurrence("one"));
    yield* store.record({
      ...storedOccurrence("two"),
      environmentId: "env-2",
      installedVersion: "2.0.0",
      installedSha: "abc",
      threadId: "other",
      occurredAt: "2026-12-31T00:00:00.000Z",
    });
    yield* store.record({ ...storedOccurrence("three"), driverOrPlatform: "claudeAgent" });
    const incidents = yield* store.list(allIncidents);
    assert.deepEqual(incidents.map((incident) => incident.occurrenceCount).toSorted(), [1, 2]);
    const both = incidents.find((incident) => incident.occurrenceCount === 2)!;
    assert.equal(both.firstSeenAt, "2026-12-31T00:00:00.000Z");
    assert.equal(both.lastSeenAt, "2027-01-01T00:00:00.000Z");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a linked incident keeps counting; a dismissed one stays closed and a repeat reopens",
  () =>
    Effect.gen(function* () {
      const store = makeStore(yield* SqlClient.SqlClient);
      const first = (yield* store.record(storedOccurrence("one")))!;
      const prUrl = "https://github.com/example/repo/pull/1";
      yield* store.setState(first.incidentId, { state: "pr_open", prUrl });
      const linked = (yield* store.record(storedOccurrence("two")))!;
      assert.deepInclude(linked, { state: "pr_open", prUrl, occurrenceCount: 2 });

      yield* store.setState(first.incidentId, { state: "dismissed" });
      const again = (yield* store.record(storedOccurrence("three")))!;
      assert.deepInclude(again, {
        episode: 2,
        priorIncidentId: first.incidentId,
        state: "recorded",
        occurrenceCount: 1,
      });
      const closed = yield* store.setState(first.incidentId, { state: "pr_open", prUrl });
      assert.equal(closed!.state, "dismissed");
      assert.lengthOf(yield* store.list({ ...allIncidents, includeDismissed: false }), 1);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

// The HTTP route

const routeDesk = ErrorDesk.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      SqlitePersistence.layerMemory,
      ServerSettings.layerTest(),
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
      }),
    ),
  ),
);

it.live("reads need read access, changes need operate access, and bad input is refused", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const reader = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
    const operator = yield* auth.issueSession({
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
    });
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          ErrorDeskHttp.routeLayer.pipe(
            Layer.provide(routeDesk),
            Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
            Layer.provideMerge(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const post = (token: string | null, body: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://localhost${ERROR_DESK_ROUTE}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token === null ? {} : { authorization: `Bearer ${token}` }),
            },
            body: JSON.stringify(body),
          }),
        );
        return { status: response.status, body: (await response.json()) as ErrorDeskResponse };
      });

    const report = { action: "report", requestId: "one", summary: "Lost /home/jane/plan.md" };
    assert.equal((yield* post(null, { action: "status" })).status, 401);
    assert.equal((yield* post(reader.token, report)).status, 403);
    assert.equal((yield* post(operator.token, { action: "auto" })).status, 400);

    const first = yield* post(operator.token, report);
    assert.equal(first.status, 200);
    assert.deepEqual((yield* post(operator.token, report)).body, first.body);
    const { incidentId } = first.body.incident!;
    const shown = yield* post(reader.token, { action: "show", incidentId });
    assert.equal(shown.body.occurrences![0]!.summary, "Lost [path]");
    assert.equal(shown.body.incident!.verdict, "unknown");

    const link = { action: "link-pr", incidentId, prUrl: "https://github.com/a/b/pull/1" };
    assert.equal(
      (yield* post(operator.token, { ...link, prUrl: "https://example.com/a/b/pull/1" })).status,
      400,
    );
    assert.equal((yield* post(operator.token, link)).body.incident!.state, "pr_open");
    assert.equal((yield* post(operator.token, { action: "dismiss", incidentId })).status, 200);
    assert.equal((yield* post(operator.token, link)).status, 409);
    const missing = { action: "dismiss", incidentId: "err-000000000000-1" };
    assert.equal((yield* post(operator.token, missing)).status, 404);
  }).pipe(Effect.provide(layerEnvironmentAuth("error-desk-auth-")), Effect.scoped),
);

// Captures that a desktop lost

type Loss = SuperwhisperLossReport["losses"][number];
const lostCapture = (captureId: string, overrides: Partial<Loss> = {}): Loss => ({
  captureId,
  threadId: null,
  failureCode: "recording_stalled",
  phase: "recording",
  hadAudio: true,
  ageMs: 60_000,
  deliveryId: null,
  appVersion: "9.9.9",
  ...overrides,
});
const reportLosses = (...losses: ReadonlyArray<Loss>) =>
  withDesk((desk) => desk.recordSuperwhisperLosses({ losses }));

it.live("counts a lost capture once however often its desktop sends it", () =>
  Effect.gen(function* () {
    yield* seedThread();
    const first = lostCapture("one", { threadId });
    const before = yield* DateTime.now;
    yield* reportLosses(first, first);
    yield* reportLosses({ ...first, ageMs: 120_000 }, lostCapture("two"));
    const [incident, ...rest] = yield* incidents;
    assert.deepEqual(rest, []);
    assert.deepInclude(incident!, {
      source: "superwhisper",
      subsystem: "capture",
      stage: "recording",
      code: "recording_stalled",
      driverOrPlatform: "macos",
      verdict: "fault",
      occurrenceCount: 2,
    });
    const shown = yield* ask({ action: "show", incidentId: incident!.incidentId });
    const occurrence = shown.occurrences!.find((candidate) => candidate.threadId === threadId)!;
    assert.deepInclude(occurrence, {
      installedVersion: "9.9.9",
      installedSha: null,
      deliveryCertainty: "confirmed_unsent",
      summary: null,
    });
    // It happened a minute before the first report, not when the report came.
    const occurredAt = Date.parse(occurrence.occurredAt);
    const after = DateTime.toEpochMillis(yield* DateTime.now);
    assert.isAtLeast(occurredAt, DateTime.toEpochMillis(before) - 60_000);
    assert.isAtMost(occurredAt, after - 60_000);
  }).pipe(Effect.provide(layer)),
);

it.live("leaves out captures that lost nothing, whatever their desktop says", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [archived, deleted, desk] = ["archived", "deleted", "desk"].map((name) =>
      ThreadId.make(`thread:${name}`),
    );
    for (const id of [archived!, deleted!, desk!]) yield* seedThread({ id });
    const at = "2027-01-01T00:00:00.000Z";
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at}
      WHERE thread_id = ${archived!}`;
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${at}
      WHERE thread_id = ${deleted!}`;
    const seed = yield* ask({ action: "report", requestId: "seed", summary: "A known fault" });
    yield* sql`INSERT INTO jones_error_desk_threads
      VALUES (${desk!}, ${seed.incident!.incidentId}, ${at})`;
    yield* sql`INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('superwhisper:arrived', 'thread:any', 'user', 0, ${at}, ${at}, '{}')`;
    yield* reportLosses(
      lostCapture("no-audio", { hadAudio: false }),
      lostCapture("cancelled", { failureCode: "cancelled_by_person" }),
      lostCapture("taken", { failureCode: "recording_taken" }),
      lostCapture("newer-no-audio", { failureCode: "from_the_future", hadAudio: false }),
      lostCapture("archived", { threadId: archived! }),
      lostCapture("deleted", { threadId: deleted! }),
      lostCapture("gone", { threadId: "thread:unknown" }),
      lostCapture("desk", { threadId: desk! }),
      lostCapture("late", { failureCode: "delivery_unacknowledged", deliveryId: "arrived" }),
    );
    assert.lengthOf(yield* incidents, 1);

    yield* reportLosses(
      lostCapture("unsent", { failureCode: "delivery_unacknowledged", deliveryId: "missing" }),
      lostCapture("access", { failureCode: "macos_access_missing", hadAudio: false }),
      lostCapture("newer", { failureCode: "from_the_future", phase: "dreaming" }),
    );
    const recorded = (yield* incidents).filter(({ source }) => source === "superwhisper");
    assert.sameDeepMembers(
      recorded.map(({ code, stage, verdict }) => [code, stage, verdict]),
      [
        ["delivery_unacknowledged", "recording", "fault"],
        ["macos_access_missing", "recording", "needs_owner"],
        ["unlisted", "unlisted", "unknown"],
      ],
    );
  }).pipe(Effect.provide(layer)),
);

it.live("accepts and drops lost captures while the desk is off", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ errorDesk: { mode: "off" } });
    yield* reportLosses(lostCapture("one"));
    assert.deepEqual(yield* incidents, []);
  }).pipe(Effect.provide(layer)),
);

it.live("takes lost captures only from a client that may operate threads, and only as codes", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const reader = yield* auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
    const operator = yield* auth.issueSession({ scopes: [AuthOrchestrationOperateScope] });
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(
            HttpApi.make("environment").add(EnvironmentHttpApi.groups.errorDesk),
          ).pipe(
            Layer.provide(ErrorDeskHttp.superwhisperHttpApiLayer.pipe(Layer.provide(routeDesk))),
            Layer.provide(layerAuthenticatedAuth),
            Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
            Layer.provideMerge(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const post = (token: string | null, loss: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://localhost${ERROR_DESK_SUPERWHISPER_ROUTE}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(token === null ? {} : { authorization: `Bearer ${token}` }),
            },
            body: JSON.stringify({ losses: [loss] }),
          }),
        );
        return response.status;
      });
    const loss = lostCapture("one");
    assert.equal(yield* post(null, loss), 401);
    assert.equal(yield* post(reader.token, loss), 403);
    assert.equal(yield* post(operator.token, { ...loss, failureCode: "What I said aloud" }), 400);
    assert.equal(yield* post(operator.token, loss), 200);
    assert.equal(yield* post(operator.token, { ...loss, newerField: true }), 200);
  }).pipe(Effect.provide(layerEnvironmentAuth("error-desk-auth-")), Effect.scoped),
);

// The CLI

const incidentId = "err-0123456789ab-1";

it.effect("each command sends one request, and a report names the thread it came from", () =>
  Effect.gen(function* () {
    const sent: ErrorDeskRequest[] = [];
    const run = Command.runWith(
      makeErrorsCommand((_flags, request) =>
        Effect.sync(() => {
          sent.push(request);
          return {};
        }),
      ),
      { version: "0.0.0" },
    );
    const prUrl = "https://github.com/a/b/pull/1";
    yield* run(["list", "--all", "--limit", "5"]);
    yield* run(["show", incidentId]);
    yield* run(["report", "It froze", "--code", "sidebar_freezes", "--request-id", "one"]);
    yield* run(["link-pr", incidentId, prUrl]);
    yield* run(["dismiss", incidentId]);
    yield* run(["status", "--json"]);
    assert.deepEqual(sent, [
      { action: "list", includeDismissed: true, limit: 5 },
      { action: "show", incidentId },
      {
        action: "report",
        requestId: "one",
        summary: "It froze",
        code: "sidebar_freezes",
        threadId: "thread:me",
      },
      { action: "link-pr", incidentId, prUrl },
      { action: "dismiss", incidentId },
      { action: "status" },
    ]);
    yield* Effect.flip(run(["show", "not-an-incident"]));
    assert.lengthOf(sent, 6);
  }).pipe(
    Effect.provideService(HostProcess.Environment, { T3CODE_THREAD_ID: "thread:me" }),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        TestConsole.layer,
      ),
    ),
  ),
);
