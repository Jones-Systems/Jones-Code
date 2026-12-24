import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  hasUnseenCompletion,
  isDelegatedTaskShownUnderParent,
  type PendingSubagentRequest,
  pendingSubagentRequestsByThread,
  pendingSubagentRequestRollupsByThread,
  pendingSubagentGuestAttentionByThread,
  hasPendingGuestMessages,
  resolveThreadAttentionPill,
  resolveThreadAttentionStatus,
  shellAttentionInput,
  subagentRequest,
  type ThreadAttentionInput,
} from "./threadAttention.ts";

const now = DateTime.makeUnsafe("2026-10-18T12:00:00.000Z");
function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make("parent"),
    projectId: ProjectId.make("project"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("parent"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}
function request(kind: NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>["kind"]) {
  return { id: RuntimeRequestId.make("request"), kind, createdAt: now };
}
function child(
  id: string,
  kind: NonNullable<OrchestrationV2ThreadShell["pendingRuntimeRequest"]>["kind"],
  overrides: Partial<OrchestrationV2ThreadShell> = {},
) {
  return shell({
    id: ThreadId.make(id),
    creationSource: "mcp",
    status: "running",
    lineage: {
      rootThreadId: ThreadId.make("parent"),
      parentThreadId: ThreadId.make("parent"),
      relationshipToParent: "subagent",
    },
    pendingRuntimeRequest: request(kind),
    ...overrides,
  });
}
const completed = () =>
  shellAttentionInput(
    shell({ latestRunId: RunId.make("run"), status: "completed", latestRunCompletedAt: now }),
  );

describe("shared native thread attention", () => {
  it.each([
    { kind: "user_input" as const, userOnly: false, jones: "user_input", restricted: undefined },
    {
      kind: "user_input" as const,
      userOnly: true,
      jones: "user_input",
      restricted: "user_only_input",
    },
    { kind: "command" as const, userOnly: false, jones: "approval", restricted: "approval" },
  ])(
    "keeps Jones propagation independent of explicit user-only rollups for $kind/$userOnly",
    ({ kind, userOnly, jones, restricted }) => {
      const parent = shell();
      const live = child("policy-child", kind);
      const asking = {
        ...live,
        pendingRuntimeRequest: { ...live.pendingRuntimeRequest!, userOnly },
      };
      expect(pendingSubagentRequestsByThread([parent, asking]).get(parent.id)).toBe(jones);
      expect(pendingSubagentRequestRollupsByThread([parent, asking]).get(parent.id)).toBe(
        restricted,
      );
      expect(
        pendingSubagentRequestsByThread([parent, { ...asking, pendingRuntimeRequest: null }]).size,
      ).toBe(0);
    },
  );

  it.each([
    "preparing",
    "queued",
    "starting",
    "running",
    "waiting",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "rolled_back",
    "idle",
  ] as const)("keeps every open question actionable while %s", (status) => {
    for (const capability of [{ blocking: false }, { blocking: true }, {}] as const) {
      const thread = shell({
        latestRunId: RunId.make("run"),
        status,
        pendingRuntimeRequest: { ...request("user_input"), ...capability },
      });
      const attention = shellAttentionInput(thread);
      expect(attention.hasPendingUserInput).toBe(true);
      expect(resolveThreadAttentionStatus(attention)).toBe("input");
      expect(resolveThreadAttentionPill({ thread: attention })).toBe("Awaiting Input");
      const cleared = shellAttentionInput({ ...thread, pendingRuntimeRequest: null });
      expect(cleared.hasPendingUserInput).toBe(false);
      expect(attention.runtime).toEqual(cleared.runtime);
    }
  });

  it("keeps an own question actionable with absent runtime", () => {
    for (const capability of [{ blocking: false }, { blocking: true }, {}] as const) {
      const attention = shellAttentionInput(
        shell({
          pendingRuntimeRequest: { ...request("user_input"), ...capability },
        }),
      );
      expect(attention.runtime).toBeNull();
      expect(attention.hasPendingUserInput).toBe(true);
      expect(resolveThreadAttentionStatus(attention)).toBe("input");
      expect(resolveThreadAttentionPill({ thread: attention })).toBe("Awaiting Input");
    }
  });

  it("prioritizes own or child approvals, then input, then runtime status", () => {
    const base = shellAttentionInput(shell({ latestRunId: RunId.make("run"), status: "running" }));
    for (const [override, status, pill] of [
      [{}, "working", "Working"],
      [{ hasPendingUserInput: true }, "input", "Awaiting Input"],
      [
        { hasPendingUserInput: true, pendingSubagentRequest: "approval" },
        "approval",
        "Pending Approval",
      ],
      [
        { pendingSubagentRequest: "user_input", hasPendingApprovals: true },
        "approval",
        "Pending Approval",
      ],
    ] as const) {
      const state = { ...base, ...override };
      expect(resolveThreadAttentionStatus(state)).toBe(status);
      expect(resolveThreadAttentionPill({ thread: state })).toBe(pill);
    }
  });
  it.each([
    "preparing",
    "queued",
    "starting",
    "running",
    "waiting",
    "idle",
    "failed",
    "completed",
  ] as const)("preserves %s runtime status and separate pill", (status) => {
    const state = shellAttentionInput(shell({ latestRunId: RunId.make("run"), status }));
    expect(state.latestRun?.providerActivityStarted).toBe(false);
    expect(resolveThreadAttentionStatus(state)).toBe(
      status === "idle"
        ? "waiting"
        : status === "failed"
          ? "failed"
          : status === "completed"
            ? "ready"
            : "working",
    );
    expect(resolveThreadAttentionPill({ thread: state })).toBe(
      ["preparing", "queued", "starting"].includes(status)
        ? "Connecting"
        : ["running", "waiting"].includes(status)
          ? "Working"
          : null,
    );
    if (status === "failed")
      expect(
        resolveThreadAttentionStatus({
          ...state,
          runtime: { ...state.runtime!, lastErrorClass: "usage_limit" },
        }),
      ).toBe("limited");
  });
  it("keeps background waits visible and excludes persistent commands", () => {
    const base = shell({
      latestRunId: RunId.make("run"),
      status: "completed",
      interactionMode: "plan",
      hasActionableProposedPlan: true,
    });
    for (const kind of ["subagent", "monitor", "background_task"] as const) {
      const state = shellAttentionInput({
        ...base,
        pendingBackgroundTasks: [{ taskId: "task", kind }],
      });
      expect(resolveThreadAttentionStatus(state)).toBe("waiting");
      expect(resolveThreadAttentionPill({ thread: state })).toBe("Waiting");
    }
    const plan = shellAttentionInput({
      ...base,
      pendingBackgroundTasks: [{ taskId: "task", kind: "command" }],
    });
    expect(resolveThreadAttentionStatus(plan)).toBe("ready");
    expect(resolveThreadAttentionPill({ thread: plan })).toBeNull();
    expect(
      resolveThreadAttentionPill({
        thread: { ...plan, runtime: { ...plan.runtime!, activeRunId: base.latestRunId } },
      }),
    ).toBeNull();
  });
  it("does not turn a stale proposed plan into a request for attention", () => {
    const stalePlan = {
      ...completed(),
      interactionMode: "plan" as const,
      hasActionableProposedPlan: true,
    };
    for (const lastVisitedAt of [undefined, null, "2026-10-18T12:00:00.000Z"]) {
      expect(resolveThreadAttentionPill({ thread: { ...stalePlan, lastVisitedAt } })).toBeNull();
    }
    expect(
      resolveThreadAttentionPill({
        thread: { ...stalePlan, lastVisitedAt: "2026-10-17T12:00:00.000Z" },
      }),
    ).toBe("Completed");
    for (const [request, pill] of [
      [{ hasPendingUserInput: true }, "Awaiting Input"],
      [{ hasPendingApprovals: true }, "Pending Approval"],
      [{ pendingSubagentRequest: "user_input" }, "Awaiting Input"],
      [{ pendingSubagentRequest: "approval" }, "Pending Approval"],
    ] as const) {
      expect(resolveThreadAttentionPill({ thread: { ...stalePlan, ...request } })).toBe(pill);
    }
  });
  it("preserves null/unavailable visits, malformed visits and unseen completion separately", () => {
    const base = completed();
    for (const lastVisitedAt of [
      undefined,
      null,
      "2026-10-18T12:00:00.000Z",
      "2026-10-19T12:00:00.000Z",
    ]) {
      expect(hasUnseenCompletion({ ...base, lastVisitedAt })).toBe(false);
    }
    for (const lastVisitedAt of ["invalid", "2026-10-17T12:00:00.000Z"]) {
      const state = { ...base, lastVisitedAt };
      expect(hasUnseenCompletion(state)).toBe(true);
      expect(resolveThreadAttentionPill({ thread: state })).toBe("Completed");
      expect(resolveThreadAttentionStatus(state)).toBe("ready");
    }
    expect(
      hasUnseenCompletion({
        ...base,
        latestRun: { ...base.latestRun!, completedAt: "invalid" },
        lastVisitedAt: "invalid",
      }),
    ).toBe(false);
  });
  it("bubbles nested live child requests with approval priority and cycle protection", () => {
    const parent = shell();
    const input = child("child-input", "user_input");
    const nested = child("grandchild", "permission", {
      lineage: { ...input.lineage, parentThreadId: input.id },
    });
    for (const threads of [
      [parent, input, nested],
      [nested, input, parent],
    ]) {
      const requests = pendingSubagentRequestsByThread(threads);
      expect(requests.get(parent.id)).toBe("approval");
      expect(requests.get(input.id)).toBe("approval");
    }
    const cycle = { ...input, lineage: { ...input.lineage, parentThreadId: nested.id } };
    expect(pendingSubagentRequestsByThread([cycle, nested]).size).toBe(2);
  });
  it("projects a linked task question onto its source thread with Jones attention parity", () => {
    const parent = shell();
    const remote = shell({
      id: ThreadId.make("remote-task"),
      creationSource: "mcp",
      status: "running",
      activityRunStatus: "running",
      delegatedFrom: {
        environmentId: EnvironmentId.make("source"),
        threadId: parent.id,
        title: parent.title,
      },
      pendingRuntimeRequest: request("user_input"),
    });
    expect(subagentRequest(remote)).toBe("user_input");
    const pending = pendingSubagentRequestsByThread(
      [parent],
      [{ parentThreadId: parent.id, request: "user_input" }],
    );
    const state = shellAttentionInput(parent, pending.get(parent.id));
    expect(resolveThreadAttentionStatus(state)).toBe("input");
    expect(resolveThreadAttentionPill({ thread: state })).toBe("Awaiting Input");
    expect(pendingSubagentRequestsByThread([remote]).size).toBe(0);
    expect(subagentRequest({ ...remote, activityRunStatus: null })).toBeNull();
    expect(
      subagentRequest({ ...remote, pendingRuntimeRequest: request("auth_refresh") }),
    ).toBeNull();
  });
  it("combines delegated requests with local descendants without losing approval priority", () => {
    const parent = shell();
    const local = child("local-child", "permission");
    const delegated = [
      { parentThreadId: local.id, request: "user_input" as const },
      { parentThreadId: parent.id, request: "user_input" as const },
    ];
    for (const threads of [
      [parent, local],
      [local, parent],
    ]) {
      const pending = pendingSubagentRequestsByThread(threads, delegated);
      expect(pending.get(parent.id)).toBe("approval");
      expect(pending.get(local.id)).toBe("user_input");
    }
  });
  it("excludes ended, auth-refresh, fork and provider-native children", () => {
    const children = [
      child("ended", "user_input", { activityRunStatus: null }),
      child("auth", "auth_refresh"),
      child("native", "permission", { creationSource: "provider" }),
      child("fork", "user_input", {
        lineage: {
          rootThreadId: ThreadId.make("parent"),
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "fork",
        },
      }),
    ];
    expect(pendingSubagentRequestsByThread(children).size).toBe(0);
    expect(
      pendingSubagentRequestsByThread([
        child("queued", "user_input", { status: "queued", activityRunStatus: "running" }),
      ]).get(ThreadId.make("parent")),
    ).toBe("user_input");
  });
  it("preserves opaque user input and auth refresh without manufacturing request semantics", () => {
    expect(
      shellAttentionInput(shell({ pendingRuntimeRequest: request("auth_refresh") }))
        .hasPendingApprovals,
    ).toBe(false);
    const opaque = shellAttentionInput(shell({ pendingRuntimeRequest: request("user_input") }));
    expect(resolveThreadAttentionStatus(opaque)).toBe("input");
    const plain: ThreadAttentionInput = shellAttentionInput(shell());
    expect(resolveThreadAttentionStatus(plain)).toBe("ready");
    expect(resolveThreadAttentionPill({ thread: plain })).toBeNull();
  });
});

describe("completed child guest attention", () => {
  const guest = (id = "guest", parent = "parent") =>
    child(id, "user_input", {
      status: "completed",
      activityRunStatus: null,
      pendingRuntimeRequest: null,
      pendingGuestMessageCount: 1,
      lineage: {
        rootThreadId: ThreadId.make("parent"),
        parentThreadId: ThreadId.make(parent),
        relationshipToParent: "subagent",
      },
    });

  it("retains guest-only attention through completed ancestors independent of provider requests", () => {
    const parent = shell();
    const middle = { ...guest("middle"), pendingGuestMessageCount: 0 };
    const leaf = guest("leaf", "middle");
    for (const threads of [
      [parent, middle, leaf],
      [leaf, middle, parent],
    ]) {
      expect(pendingSubagentGuestAttentionByThread(threads)).toEqual(
        new Set([parent.id, middle.id]),
      );
      expect(pendingSubagentRequestsByThread(threads).size).toBe(0);
      expect(subagentRequest(leaf)).toBeNull();
    }
  });

  it("bounds cycles and missing ancestors, stops at fork boundaries and deduplicates children", () => {
    const first = guest("first", "second");
    const second = guest("second", "first");
    expect(pendingSubagentGuestAttentionByThread([first, second])).toEqual(
      new Set([first.id, second.id]),
    );
    expect(pendingSubagentGuestAttentionByThread([guest("orphan", "missing")]).size).toBe(0);
    const fork = shell({
      id: ThreadId.make("fork"),
      lineage: {
        rootThreadId: ThreadId.make("parent"),
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "fork",
      },
    });
    expect(
      pendingSubagentGuestAttentionByThread([
        shell(),
        fork,
        guest("leaf", "fork"),
        guest("leaf", "fork"),
      ]),
    ).toEqual(new Set([fork.id]));
  });

  it("keeps optional counts and provider-native requests separate from actual guest attention", () => {
    const parent = shell();
    for (const count of [undefined, 0]) {
      const resolved = { ...guest(), pendingGuestMessageCount: count };
      expect(hasPendingGuestMessages(resolved)).toBe(false);
      expect(pendingSubagentGuestAttentionByThread([parent, resolved]).size).toBe(0);
    }
    const native = {
      ...guest(),
      creationSource: "provider" as const,
      pendingRuntimeRequest: request("permission"),
    };
    expect(pendingSubagentRequestsByThread([parent, native]).size).toBe(0);
    expect(pendingSubagentGuestAttentionByThread([parent, native])).toEqual(new Set([parent.id]));
  });
});

describe("delegated task list membership", () => {
  const origin = EnvironmentId.make("origin");
  const parent = shell();
  const task = shell({
    id: ThreadId.make("remote-task"),
    delegatedFrom: { environmentId: origin, threadId: parent.id, title: parent.title },
    status: "waiting",
  });
  const localChild = (id: string, parentId: ThreadId | null) =>
    shell({
      id: ThreadId.make(id),
      lineage: {
        rootThreadId: parent.id,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
    });
  const middle = localChild("middle", parent.id);
  const leaf = localChild("leaf", middle.id);
  const delegatedRoot = {
    ...parent,
    delegatedFrom: {
      environmentId: EnvironmentId.make("third-environment"),
      threadId: ThreadId.make("other-parent"),
      title: "Other parent",
    },
  };
  const settledRoot = { ...parent, settledOverride: "settled" as const };
  const chains = [
    { name: "unsettled root", rows: [parent], parentId: parent.id, hidden: true },
    { name: "settled root", rows: [settledRoot], parentId: parent.id, hidden: false },
    {
      name: "complete nested chain",
      rows: [parent, middle, leaf],
      parentId: leaf.id,
      hidden: true,
    },
    {
      name: "nested settled root",
      rows: [settledRoot, middle, leaf],
      parentId: leaf.id,
      hidden: false,
    },
    {
      name: "null subagent parent",
      rows: [localChild("leaf", null)],
      parentId: leaf.id,
      hidden: false,
    },
    { name: "missing middle", rows: [parent, leaf], parentId: leaf.id, hidden: false },
    {
      name: "self loop",
      rows: [localChild("leaf", leaf.id)],
      parentId: leaf.id,
      hidden: false,
    },
    {
      name: "two-row cycle",
      rows: [localChild("middle", leaf.id), leaf],
      parentId: leaf.id,
      hidden: false,
    },
    { name: "remote delegated root", rows: [delegatedRoot], parentId: parent.id, hidden: false },
    {
      name: "remote delegated root with local child",
      rows: [delegatedRoot, middle, leaf],
      parentId: leaf.id,
      hidden: false,
    },
  ];
  const requests: ReadonlyMap<ThreadId, PendingSubagentRequest> = new Map();

  it("requires delegation and a parent in an enabled environment", () => {
    const parents = new Map([[parent.id, parent]]);
    expect(isDelegatedTaskShownUnderParent(parent, parents, requests)).toBe(false);
    expect(isDelegatedTaskShownUnderParent(task, null, requests)).toBe(false);
    expect(isDelegatedTaskShownUnderParent(task, new Map(), requests)).toBe(false);
  });

  it.each(chains)("keeps an idle delegate hidden under $name", ({ rows, parentId }) => {
    expect(
      isDelegatedTaskShownUnderParent(
        { ...task, delegatedFrom: { ...task.delegatedFrom!, threadId: parentId } },
        new Map(rows.map((row) => [row.id, row])),
        requests,
      ),
    ).toBe(true);
  });

  for (const source of [
    "own approval",
    "own input",
    "local descendant approval",
    "local descendant input",
  ] as const) {
    it.each(chains)(`${source}: $name`, ({ rows, parentId, hidden }) => {
      const kind = source.endsWith("input") ? "user_input" : "command";
      const own = source.startsWith("own");
      const asking = {
        ...task,
        delegatedFrom: { ...task.delegatedFrom!, threadId: parentId },
        pendingRuntimeRequest: own ? request(kind) : null,
      };
      const nested: ReadonlyMap<ThreadId, PendingSubagentRequest> = own
        ? requests
        : new Map([[task.id, kind === "command" ? "approval" : "user_input"]]);
      expect(
        isDelegatedTaskShownUnderParent(asking, new Map(rows.map((row) => [row.id, row])), nested),
      ).toBe(hidden);
    });
  }

  it.each([
    { status: "waiting" as const, pendingRuntimeRequest: request("auth_refresh") },
    { status: "completed" as const, pendingRuntimeRequest: request("user_input") },
    { status: "failed" as const, pendingRuntimeRequest: request("command") },
    {
      status: "waiting" as const,
      activityRunStatus: null,
      pendingRuntimeRequest: request("user_input"),
    },
  ])("does not reveal authentication or nonlive requests: %j", (overrides) => {
    expect(
      isDelegatedTaskShownUnderParent(
        { ...task, ...overrides },
        new Map([[parent.id, settledRoot]]),
        requests,
      ),
    ).toBe(true);
  });
});

it("keeps the sidebar connecting for active run 26 while later run 27 is queued", () => {
  const attention = shellAttentionInput(
    shell({
      activeRunId: RunId.make("synthetic-run-26"),
      activityRunStatus: "starting",
      activityRunStartedAt: null,
      latestRunId: RunId.make("synthetic-run-27"),
      status: "queued",
      latestRunStartedAt: null,
      latestRunRequestedAt: now,
    }),
  );
  expect(attention.latestRun?.runId).toBe("synthetic-run-27");
  expect(attention.runtime?.activeRunId).toBe("synthetic-run-26");
  expect(resolveThreadAttentionPill({ thread: attention })).toBe("Connecting");
});
