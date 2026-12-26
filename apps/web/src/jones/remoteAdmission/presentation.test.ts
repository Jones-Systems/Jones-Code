import { describe, expect, it } from "vite-plus/test";
import type { RemoteAdmissionRecord } from "@t3tools/contracts/jones/remoteAdmission";
import {
  admissionCategory,
  admissionTarget,
  admissionPresentation,
  admissionStatus,
  formatSourceLabel,
  groupAdmissions,
} from "./presentation";
import { admissionFixture, contextAdmissionFixture } from "./testFixtures";
import type { Item } from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import { requestTone } from "./requestTone";
import { formatRequestTime } from "./requestTime";

describe("owner remote request presentation", () => {
  it("groups service failures separately from risk and scopes identical labels by authenticated source", () => {
    const risk = admissionFixture();
    const unavailable = admissionFixture({ id: "failed", category: "evaluation_unavailable" });
    const interrupted = admissionFixture({ id: "interrupted", category: "evaluation_interrupted" });
    const other = admissionFixture({
      id: "other",
      envelope: { ...risk.envelope, identity: { clientId: "other", linkId: null } },
    });
    expect(
      groupAdmissions([risk, unavailable, interrupted, other]).map((group) => group.records.length),
    ).toEqual([1, 2, 1]);
    expect(admissionCategory(unavailable)).toBe("Evaluator service failure");
    expect(admissionCategory(risk)).toBe("Request review");
    expect(admissionStatus(admissionFixture({ status: "dispatching" }))).toContain("unknown");
    expect(admissionStatus(admissionFixture({ status: "approved" }))).toBe(
      "Approved · awaiting dispatch",
    );
  });
  it("shows received task text, authenticated sender label, and envelope-scoped location", () => {
    const record = {
      envelope: {
        operation: "t3_thread_launch",
        target: { threadId: null, projectId: "project" },
        payload: {
          params: { title: "Fix layout", message: "Make the button readable" },
          invocation: { client: { label: "VPS peer" } },
          target: {
            threads: [{ worktreePath: "/synthetic/task" }],
            projects: [{ id: "project", workspaceRoot: "/synthetic/root" }],
          },
        },
      },
    } as unknown as RemoteAdmissionRecord;
    expect(admissionPresentation(record)).toMatchObject({
      title: "Fix layout",
      message: "Make the button readable",
      source: "VPS peer",
      target: { projectId: "project", threadId: null, location: "/synthetic/root" },
    });
  });
  it("uses stored schedule text when a remote request starts a schedule", () => {
    const record = {
      envelope: {
        operation: "run_scheduled_task_now",
        target: { threadId: null, projectId: null },
        payload: { params: {}, target: { scheduled: { prompt: "Check the synthetic project" } } },
      },
    } as unknown as RemoteAdmissionRecord;
    expect(admissionPresentation(record).message).toBe("Check the synthetic project");
  });
});

function contextRecord(context: Record<string, unknown>, client: Record<string, unknown> = {}) {
  const record = contextAdmissionFixture();
  return {
    ...record,
    envelope: {
      ...record.envelope,
      payload: {
        params: {},
        invocation: {
          client: { label: "Authenticated\u202e laptop", sessionId: "session", ...client },
        },
        advisory: {
          schemaVersion: "t3.remote-admission-advisory/v1",
          requestContext: { schemaVersion: "t3.linked-request-context/v1", ...context },
        },
      },
    },
  } as unknown as RemoteAdmissionRecord;
}

describe("sender context and receiver target boundaries", () => {
  it.each(["2026-02-30T00:00:00Z", "malformed", "2026-10-24T12:00:00+00:00", null])(
    "never labels invalid sender time %s as sent",
    (sentAt) => {
      expect(admissionPresentation(contextRecord({ sentAt })).sentAt).toBeNull();
    },
  );
  it("keeps independently valid parts, authenticates the source label, and preserves raw data", () => {
    const record = contextRecord({
      sentAt: "2026-10-24T11:59:00Z",
      label: "Spoofed label",
      thread: { threadId: "thread", title: "Readable thread" },
      parent: { threadId: "bad\u202eID" },
      project: { projectId: "project", title: "Readable project", icon: { kind: "future-icon" } },
    });
    const before = JSON.stringify(record);
    const view = admissionPresentation(record);
    expect(view.source).toBe("Authenticated laptop");
    expect(view.sentAt).toBe("2026-10-24T11:59:00Z");
    expect(view.thread?.label).toBe("Readable thread");
    expect(view.parent).toBeNull();
    expect(view.project).toMatchObject({ label: "Readable project", icon: null });
    expect(JSON.stringify(record)).toBe(before);
    expect(
      admissionPresentation(
        contextRecord({
          sentAt: "bad",
          thread: { threadId: "thread" },
          project: { projectId: "project", icon: { kind: "emoji", emoji: 42 } },
        }),
      ),
    ).toMatchObject({ sentAt: null, thread: { label: "Thread thread" }, project: { icon: null } });
  });
  it("retains unknown-icon context after storage roundtrip, including explicit null", () => {
    for (const icon of [{ kind: "future-icon" }, null]) {
      const record = JSON.parse(
        JSON.stringify(
          contextRecord({
            sentAt: "2026-10-24T11:59:00Z",
            project: { projectId: "p", title: "Project", icon },
          }),
        ),
      ) as RemoteAdmissionRecord;
      expect(admissionPresentation(record)).toMatchObject({
        sentAt: "2026-10-24T11:59:00Z",
        project: { label: "Project", icon: null },
      });
    }
  });
  it("uses legacy context only with a matching session, and matches thread IDs for title fallback", () => {
    const origin = {
      linkSessionId: "session",
      thread: { threadId: "legacy", title: "Legacy\u202e title\n👩‍💻" },
    };
    const legacy = contextRecord({}, { remoteOrigin: origin });
    expect(admissionPresentation(legacy)).toMatchObject({
      sentAt: null,
      thread: { label: "Legacy title 👩‍💻" },
    });
    expect(
      admissionPresentation(
        contextRecord({}, { remoteOrigin: { ...origin, linkSessionId: "other" } }),
      ).thread,
    ).toBeNull();
    expect(
      admissionPresentation(
        contextRecord({ thread: { threadId: "legacy" } }, { remoteOrigin: origin }),
      ).thread?.label,
    ).toBe("Legacy title 👩‍💻");
    expect(
      admissionPresentation(
        contextRecord({ thread: { threadId: "different" } }, { remoteOrigin: origin }),
      ).thread?.label,
    ).toBe("Thread different");
    const noAdvisory = {
      ...legacy,
      envelope: {
        ...legacy.envelope,
        payload: { invocation: { client: { sessionId: "session", remoteOrigin: origin } } },
      },
    };
    expect(admissionPresentation(noAdvisory).thread?.label).toBe("Legacy title 👩‍💻");
  });
  it("keeps a missing sender time distinct from an invalid one and does not use issuedAt", () => {
    expect(
      admissionPresentation(contextRecord({ issuedAt: "2026-10-24T11:59:00Z" })),
    ).toMatchObject({ sentAt: null, invalidSentAt: null, title: null });
    expect(admissionPresentation(contextRecord({ sentAt: "bad" }))).toMatchObject({
      sentAt: null,
      invalidSentAt: "bad",
    });
  });
  it.each([
    ["t3_thread_launch", "Start task"],
    ["t3_thread_send", "Send message"],
    ["schedule_task", "Scheduled task"],
    ["update_scheduled_task", "Update a scheduled task"],
    ["run_scheduled_task_now", "Run a scheduled task now"],
    ["t3_thread_link", "Link threads"],
    ["other", "Remote request · other"],
    ["__proto__", "Remote request · __proto__"],
  ])("names operation %s", (operation, label) => {
    const record = admissionFixture();
    expect(
      admissionPresentation({ ...record, envelope: { ...record.envelope, operation } }).operation,
    ).toBe(label);
  });
  it("uses only envelope IDs and matching captured entries, and never invents deletion from cache absence", () => {
    const record = contextAdmissionFixture();
    expect(admissionTarget(record)).toEqual({
      threadId: "receiver-thread",
      projectId: "synthetic-project",
      threadState: null,
      projectState: null,
      location: "/synthetic/worktree",
    });
    const scheduled = {
      ...record,
      envelope: {
        ...record.envelope,
        target: { ...record.envelope.target, threadId: null, projectId: null },
        payload: {
          params: { threadId: "untrusted-param" },
          target: {
            scheduled: { threadId: "scheduled-thread", projectId: "scheduled-project" },
            threads: [{ id: "scheduled-thread", projectId: "captured-project", missing: true }],
            projects: [{ id: "captured-project", deletedAt: "2026-10-24T00:00:00Z" }],
          },
        },
      },
    };
    expect(admissionTarget(scheduled)).toMatchObject({
      threadId: "scheduled-thread",
      projectId: "captured-project",
      threadState: "not found when requested",
      projectState: "deleted when requested",
      location: null,
    });
    expect(
      admissionTarget(
        contextRecord({
          project: { projectId: "sender-project" },
          thread: { threadId: "sender-thread" },
        }),
      ),
    ).toMatchObject({
      threadId: "receiver-thread",
      projectId: "synthetic-project",
      threadState: null,
      projectState: null,
    });
  });
});

const heldItem: Item = {
  record: admissionFixture(),
  attempt: "original",
  blocked: false,
  accessId: null,
  grantEligible: false,
  outcome: null,
  availability: "unknown",
  threadId: null,
  messageStage: null,
  reason: null,
  canRetry: false,
  canRecheck: false,
};
const dispatchedItem = { ...heldItem, record: admissionFixture({ status: "dispatched" }) };

describe("request status tone", () => {
  it("marks held work for the owner and keeps a removed row neutral", () => {
    expect(requestTone(heldItem)).toBe("attention");
    expect(requestTone({ ...heldItem, blocked: true })).toBe("warning");
    expect(requestTone(heldItem, true)).toBe("neutral");
  });

  it("never colors an unconfirmed outcome as success", () => {
    expect(requestTone({ ...dispatchedItem, outcome: "unknown" })).toBe("warning");
    expect(requestTone({ ...dispatchedItem, outcome: "created", availability: "unknown" })).toBe(
      "warning",
    );
    expect(requestTone({ ...dispatchedItem, outcome: "created", availability: "available" })).toBe(
      "success",
    );
    expect(
      requestTone({
        ...dispatchedItem,
        dispatchResult: { outcome: "unknown", reasonCode: "x", errorCode: null, message: null },
      }),
    ).toBe("warning");
    expect(requestTone({ ...heldItem, record: admissionFixture({ status: "dispatching" }) })).toBe(
      "warning",
    );
    expect(requestTone(dispatchedItem)).toBe("neutral");
  });

  it("separates failure from success", () => {
    expect(requestTone({ ...dispatchedItem, outcome: "failed" })).toBe("error");
    expect(requestTone({ ...dispatchedItem, outcome: "not_created" })).toBe("error");
    expect(requestTone({ ...dispatchedItem, outcome: "succeeded" })).toBe("success");
    expect(
      requestTone({
        ...dispatchedItem,
        dispatchResult: { outcome: "failure", reasonCode: "x", errorCode: "x", message: null },
      }),
    ).toBe("error");
  });
});

const normalize = (text: string) => text.replace(/[\u202f\u00a0]/gu, " ");
const format = (
  iso: string,
  now: string,
  full = false,
  mode: "12-hour" | "24-hour" | "locale" = "12-hour",
) => normalize(formatRequestTime(iso, mode, { nowMs: Date.parse(now), locale: "en-US", full }));

describe("Requests Eastern clock", () => {
  it.each([
    ["2026-03-08T06:59:59Z", "1:59 AM EST"],
    ["2026-03-08T07:00:00Z", "3:00 AM EDT"],
    ["2026-11-01T05:59:59Z", "1:59 AM EDT"],
    ["2026-11-01T06:00:00Z", "1:00 AM EST"],
  ])("formats the DST boundary %s", (iso, expected) => {
    expect(format(iso, iso)).toBe(expected);
  });
  it("compares Eastern days rather than UTC dates", () => {
    expect(format("2026-10-24T01:00:00Z", "2026-10-24T12:00:00Z")).toBe("yesterday at 9:00 PM EDT");
    expect(format("2026-10-23T23:00:00Z", "2026-10-24T01:00:00Z")).toBe("7:00 PM EDT");
    expect(format("2026-03-08T04:30:00Z", "2026-03-09T03:30:00Z")).toBe(
      "yesterday at 11:30 PM EST",
    );
  });
  it("dates earlier, future and other-year days and includes seconds in details", () => {
    const now = "2026-10-24T12:00:00Z";
    expect(format("2026-10-03T13:00:00Z", now)).toBe("10/3 9:00 AM EDT");
    expect(format("2025-12-30T14:00:00Z", now)).toBe("12/30/2025 9:00 AM EST");
    expect(format("2026-10-25T13:00:00Z", now)).toBe("10/25 9:00 AM EDT");
    expect(format("2027-01-01T14:00:00Z", now)).toBe("1/1/2027 9:00 AM EST");
    expect(format(now, now, true)).toBe("10/24/2026 8:00:00 AM EDT");
  });
  it("respects 24-hour and locale clocks while retaining the zone", () => {
    expect(format("2026-10-24T04:00:00Z", "2026-10-24T12:00:00Z", false, "24-hour")).toBe(
      "00:00 EDT",
    );
    expect(format("2026-10-24T12:00:00Z", "2026-10-24T12:00:00Z", false, "locale")).toBe(
      "8:00 AM EDT",
    );
    expect(formatRequestTime("invalid", "locale")).toBe("Invalid time");
  });
});

describe("source label shortening and delegated parent decoding", () => {
  it.each([
    ["T3 Code · MJones’s Mac mini (2)", "Mini"],
    ["T3 Code · MJones's Mac mini", "Mini"],
    ["Jones Code · MJones's MacBook Pro", "Laptop"],
    ["T3 Code · VPS", "VPS"],
    ["T3 Code · Office Desktop", "Office Desktop"],
    ["Authenticated laptop", "Authenticated laptop"],
    ["T3 Code ·   ", null],
  ])("formats peer client label %s as %s", (raw, expected) => {
    expect(formatSourceLabel(raw)).toBe(expected);
  });

  it("extracts bound sourceEnvironmentId and sanitized params.delegatedFrom", () => {
    const base = contextAdmissionFixture();
    const record: RemoteAdmissionRecord = {
      ...base,
      envelope: {
        ...base.envelope,
        payload: {
          ...(base.envelope.payload as Record<string, unknown>),
          params: {
            title: "Laptop settlement evidence",
            delegatedFrom: {
              environmentId: "env-mini",
              threadId: "parent-thread-1",
              title: "Monitor\u202e verification",
            },
          },
          invocation: {
            client: {
              label: "T3 Code · MJones’s Mac mini (2)",
              sessionId: "bound-session",
              remoteOrigin: {
                environmentId: "env-mini",
                linkSessionId: "bound-session",
              },
            },
          },
        },
      },
    };
    const view = admissionPresentation(record);
    expect(view.source).toBe("Mini");
    expect(view.sourceEnvironmentId).toBe("env-mini");
    expect(view.delegatedFrom).toEqual({
      environmentId: "env-mini",
      threadId: "parent-thread-1",
      title: "Monitor verification",
    });

    const unbound = admissionPresentation({
      ...record,
      envelope: {
        ...record.envelope,
        payload: {
          ...(record.envelope.payload as Record<string, unknown>),
          invocation: {
            client: {
              label: "T3 Code · MJones’s Mac mini (2)",
              sessionId: "different-session",
              remoteOrigin: {
                environmentId: "env-mini",
                linkSessionId: "bound-session",
              },
            },
          },
        },
      },
    });
    expect(unbound.sourceEnvironmentId).toBeNull();
  });
});
