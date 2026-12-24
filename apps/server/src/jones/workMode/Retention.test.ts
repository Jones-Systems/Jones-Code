import { describe, expect, it } from "@effect/vitest";
import { CommandId, MessageId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import { workModeFixture } from "./Fixtures.testkit.ts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { makeWorkModeRetentionProbe, workModeRetainsSession } from "./Retention.ts";

// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- legacy Jones error class predates schema tagged errors
class ProjectionReadUnavailable extends Data.TaggedError("ProjectionReadUnavailable") {}

const fixture = workModeFixture();
const input = {
  projection: fixture,
  providerSessionId: fixture.providerSessions[0]!.id,
  providerInstanceId: fixture.thread.providerInstanceId,
  nowMs: 30 * 60_000,
};

describe("Work mode session retention", () => {
  it("retains a first eligible context until the initial age limit", () => {
    for (const nowMs of [0, 30 * 60_000, 55 * 60_000, 90 * 60_000])
      expect(workModeRetainsSession({ ...input, nowMs })).toBe(true);
    expect(workModeRetainsSession({ ...input, nowMs: 90 * 60_000 + 1 })).toBe(false);
    expect(workModeRetainsSession({ ...input, nowMs: Number.NaN })).toBe(false);
  });

  it("retains an established native conversation beyond nine intervals", () => {
    const message = {
      ...fixture.messages[0]!,
      id: MessageId.make("work-mode:retained"),
      text: "@@@@@",
      createdBy: "system" as const,
      creationSource: "server" as const,
    };
    const projection = {
      ...fixture,
      messages: [message],
      runs: fixture.runs.map((run) => ({ ...run, userMessageId: message.id })),
    };
    expect(workModeRetainsSession({ ...input, projection, nowMs: 9 * 55 * 60_000 })).toBe(true);
  });

  it("checks snooze against the real clock, including snoozes ending before dispatch is due", () => {
    const projection = {
      ...fixture,
      thread: { ...fixture.thread, snoozedUntil: DateTime.makeUnsafe(31 * 60_000) },
    };
    expect(workModeRetainsSession({ ...input, projection })).toBe(false);
    expect(workModeRetainsSession({ ...input, projection, nowMs: 31 * 60_000 })).toBe(true);
  });

  it("requires the same native provider session and instance", () => {
    expect(
      workModeRetainsSession({ ...input, providerSessionId: ProviderSessionId.make("other") }),
    ).toBe(false);
    expect(
      workModeRetainsSession({ ...input, providerInstanceId: ProviderInstanceId.make("other") }),
    ).toBe(false);
    expect(
      workModeRetainsSession({
        ...input,
        projection: {
          ...fixture,
          providerThreads: [{ ...fixture.providerThreads[0]!, nativeThreadRef: null }],
        },
      }),
    ).toBe(false);
  });

  it("excludes archived, deleted, settled, blocked, subagent and fork threads", () => {
    const at = DateTime.makeUnsafe(0);
    for (const patch of [
      { archivedAt: at },
      { deletedAt: at },
      { settledAt: at },
      { settledOverride: "settled" as const },
      { threadMessagesBlocked: true },
      {
        selfSettlement: {
          mcpCredentialId: "credential",
          commandId: CommandId.make("settle"),
          runId: fixture.runs[0]!.id,
          providerSessionId: input.providerSessionId,
          providerInstanceId: input.providerInstanceId,
        },
      },
      {
        forkedFrom: {
          type: "run" as const,
          threadId: fixture.thread.id,
          runId: fixture.runs[0]!.id,
        },
      },
      ...(["subagent", "fork"] as const).map((relationshipToParent) => ({
        lineage: {
          ...fixture.thread.lineage,
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent,
        },
      })),
    ]) {
      expect(
        workModeRetainsSession({
          ...input,
          projection: { ...fixture, thread: { ...fixture.thread, ...patch } },
        }),
      ).toBe(false);
    }
  });

  it("excludes stopped or failed sessions, unfinished runs and background-held contexts", () => {
    for (const status of ["stopped", "error"] as const)
      expect(
        workModeRetainsSession({
          ...input,
          projection: {
            ...fixture,
            providerSessions: [{ ...fixture.providerSessions[0]!, status }],
          },
        }),
      ).toBe(false);
    expect(
      workModeRetainsSession({
        ...input,
        projection: {
          ...fixture,
          providerSessions: [{ ...fixture.providerSessions[0]!, lastError: "runtime failed" }],
        },
      }),
    ).toBe(false);
    for (const status of ["waiting", "running", "cancelled", "failed", "interrupted"] as const)
      expect(
        workModeRetainsSession({
          ...input,
          projection: { ...fixture, runs: [{ ...fixture.runs[0]!, status }] },
        }),
      ).toBe(false);
    expect(
      workModeRetainsSession({
        ...input,
        projection: {
          ...fixture,
          providerThreads: [
            {
              ...fixture.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "held", kind: "monitor" }],
            },
          ],
        },
      }),
    ).toBe(false);
    expect(
      workModeRetainsSession({ ...input, projection: { ...fixture, providerTurns: [] } }),
    ).toBe(false);
  });
});

it.effect("does not read conversation state while Work mode is disabled", () =>
  Effect.gen(function* () {
    let reads = 0;
    const probe = makeWorkModeRetentionProbe({
      enabled: Effect.succeed(false),
      projection: () =>
        Effect.sync(() => {
          reads += 1;
          return fixture;
        }),
    });
    expect(yield* probe(fixture.thread.id, input.providerSessionId, input.providerInstanceId)).toBe(
      false,
    );
    expect(reads).toBe(0);
  }),
);

it.effect("retention probe uses current eligibility and refuses unreadable state", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(30 * 60_000);
    const probe = makeWorkModeRetentionProbe({
      enabled: Effect.succeed(true),
      projection: () => Effect.succeed(fixture),
    });
    expect(yield* probe(fixture.thread.id, input.providerSessionId, input.providerInstanceId)).toBe(
      true,
    );
    expect(
      yield* probe(
        fixture.thread.id,
        ProviderSessionId.make("replacement"),
        input.providerInstanceId,
      ),
    ).toBe(false);
    const unavailable = makeWorkModeRetentionProbe({
      enabled: Effect.succeed(true),
      projection: () => Effect.fail(new ProjectionReadUnavailable()),
    });
    expect(
      yield* unavailable(fixture.thread.id, input.providerSessionId, input.providerInstanceId),
    ).toBe(false);
  }),
);
