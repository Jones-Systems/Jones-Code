import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { loadScenario } from "./scenario-api.mjs";
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { configureFollowUpBehavior, closeSettingsModal } from "./support/native-ui.mjs";
import {
  installCheckpointWorktree,
  issuedConnection,
  decodeMcpResponse,
  assertContinuity,
  assertFreshAdmission,
  respondToSteer,
  syntheticThreadLoads,
  selectionA,
  selectionB,
} from "./thread-self-configure-support.mjs";

NodeTest.test("MCP connection comes only from app-issued thread configuration", () => {
  const params = {
    config: {
      "mcp_servers.t3-code": {
        url: "http://127.0.0.1:43773/mcp",
        http_headers: { Authorization: "Bearer synthetic" },
      },
    },
  };
  NodeAssert.deepEqual(issuedConnection(params), {
    url: "http://127.0.0.1:43773/mcp",
    authorization: "Bearer synthetic",
  });
  for (const value of [
    {},
    { endpoint: "http://127.0.0.1:1/mcp" },
    {
      config: {
        "mcp_servers.t3-code": {
          url: "http://example.test/mcp",
          http_headers: { Authorization: "Bearer synthetic" },
        },
      },
    },
    { config: { "mcp_servers.t3-code": { url: "http://127.0.0.1:1/mcp" } } },
  ])
    NodeAssert.throws(() => issuedConnection(value), /MCP connection/);
});

NodeTest.test("MCP connection rejects the old nested thread configuration", () => {
  NodeAssert.throws(
    () =>
      issuedConnection({
        config: {
          mcp_servers: {
            "t3-code": {
              url: "http://127.0.0.1:43773/mcp",
              http_headers: { Authorization: "Bearer synthetic" },
            },
          },
        },
      }),
    /MCP connection missing/,
  );
});

NodeTest.test(
  "MCP response decoder correlates JSON and SSE without mistaking notifications for receipts",
  () => {
    NodeAssert.deepEqual(decodeMcpResponse('{"id":7,"result":{"ok":true}}', 7), { ok: true });
    NodeAssert.deepEqual(
      decodeMcpResponse(
        'event: message\ndata: {"method":"notification"}\n\n' +
          'event: message\ndata: {"id":7,"result":{"ok":true}}\n\n',
        7,
      ),
      { ok: true },
    );
    for (const text of ['{"id":8,"result":{}}', '{"id":7,"error":{"message":"private"}}'])
      NodeAssert.throws(() => decodeMcpResponse(text, 7), /protocol response rejected/);
  },
);

NodeTest.test("the synthetic peer records one steer on A with the app's message ID", () => {
  const frames = [];
  const turn = { id: "turn-a", status: "inProgress", items: [] };
  const params = {
    threadId: "native-a",
    expectedTurnId: turn.id,
    clientUserMessageId: "composer-message",
    input: [{ type: "text", text: "NATIVE_ORDINARY_FOLLOWUP" }],
  };
  const steer = (overrides = {}) =>
    respondToSteer({
      id: 7,
      params: { ...params, ...overrides },
      threadId: "native-a",
      turn,
      itemId: "native-item",
      write: (frame) => frames.push(frame),
    });
  for (const invalid of [
    { threadId: "native-b" },
    { expectedTurnId: "other-turn" },
    { clientUserMessageId: undefined },
    { input: [{ type: "text", text: "NATIVE_FRESH_B" }] },
  ])
    NodeAssert.throws(() => steer(invalid), /synthetic steer/);
  NodeAssert.deepEqual(frames, []);

  steer();
  NodeAssert.throws(() => steer(), /duplicate synthetic steer/);
  const item = {
    type: "userMessage",
    id: "native-item",
    clientId: "composer-message",
    content: params.input,
  };
  const event = { threadId: "native-a", turnId: "turn-a", item };
  NodeAssert.deepEqual(frames, [
    { id: 7, result: { turnId: "turn-a" } },
    { method: "item/started", params: { ...event, startedAtMs: 1000 } },
    { method: "item/completed", params: { ...event, completedAtMs: 1000 } },
  ]);
  NodeAssert.deepEqual(turn.items, [item]);
});

NodeTest.test(
  "synthetic retirement lists only this peer's writers and closes the idle target once",
  () => {
    const frames = [];
    let active = "native-a";
    const loads = syntheticThreadLoads(
      (frame) => frames.push(frame),
      () => active,
    );
    loads.load("native-a");
    NodeAssert.deepEqual(loads.status("native-a"), { type: "active", activeFlags: [] });
    NodeAssert.throws(() => loads.unsubscribe(1, "native-a"), /active synthetic unsubscribe/);
    NodeAssert.deepEqual(frames, []);

    active = undefined;
    loads.list(2);
    NodeAssert.deepEqual(loads.status("native-a"), { type: "idle" });
    loads.listTerminals(3, "native-a");
    loads.load("sibling");
    loads.list(4);
    loads.unsubscribe(5, "unknown");
    loads.unsubscribe(6, "native-a");
    loads.unsubscribe(7, "native-a");
    NodeAssert.deepEqual(loads.status("native-a"), { type: "notLoaded" });
    loads.list(8);
    NodeAssert.deepEqual(frames, [
      { id: 2, result: { data: ["native-a"], nextCursor: null } },
      { id: 3, result: { data: [], nextCursor: null } },
      { id: 4, result: { data: ["native-a", "sibling"], nextCursor: null } },
      { id: 5, result: { status: "notLoaded" } },
      { id: 6, result: { status: "unsubscribed" } },
      { method: "thread/closed", params: { threadId: "native-a" } },
      { id: 7, result: { status: "notLoaded" } },
      { id: 8, result: { data: ["sibling"], nextCursor: null } },
    ]);
  },
);

function continuity() {
  const executionPrecondition = {
    runId: "run-a",
    attemptId: "attempt-a",
    providerThreadId: "provider-a",
    providerSessionId: "session-a",
    runtimeGeneration: "generation-a",
  };
  return {
    before: { executionPrecondition },
    after: {
      executionPrecondition: structuredClone(executionPrecondition),
      currentExecution: { requestedSelection: structuredClone(selectionA) },
      savedSelection: structuredClone(selectionB),
    },
    projection: { runs: [{ id: "run-a" }], attempts: [{ id: "attempt-a" }] },
    nativeThreadId: "native-a",
    processId: "process-a",
    trace: ["thread/start", "turn/start", "turn/steer"].map((method) => ({
      method,
      nativeThreadId: "native-a",
      processId: "process-a",
      ...(method === "turn/steer" ? { input: "NATIVE_ORDINARY_FOLLOWUP" } : {}),
    })),
  };
}
NodeTest.test(
  "continuity oracle accepts a held A with saved B and one real steering receipt",
  () => {
    NodeAssert.doesNotThrow(() => assertContinuity(continuity()));
  },
);
NodeTest.test(
  "continuity oracle rejects each replacement, duplicate, wrong destination and interrupted execution",
  () => {
    const mutations = [
      (v) => {
        v.after.executionPrecondition.runId = "replacement";
      },
      (v) => {
        v.after.executionPrecondition.attemptId = "replacement";
      },
      (v) => {
        v.after.executionPrecondition.runtimeGeneration = "replacement";
      },
      (v) => {
        v.after.executionPrecondition.providerSessionId = "replacement";
      },
      (v) => {
        v.after.currentExecution.requestedSelection = selectionB;
      },
      (v) => {
        v.after.savedSelection = selectionA;
      },
      (v) => {
        v.projection.runs.push({ id: "extra" });
      },
      (v) => {
        v.projection.attempts.push({ id: "extra" });
      },
      (v) => {
        v.trace.push({ ...v.trace[2] });
      },
      (v) => {
        v.trace.push({ ...v.trace[1] });
      },
      (v) => {
        v.trace.push({ ...v.trace[0], method: "thread/resume" });
      },
      (v) => {
        v.trace.push({ ...v.trace[1], method: "turn/interrupt" });
      },
      (v) => {
        v.trace[2].processId = "replacement";
      },
      (v) => {
        v.trace[2].input = "different";
      },
      (v) => {
        v.trace.pop();
      },
    ];
    for (const mutate of mutations) {
      const value = continuity();
      mutate(value);
      NodeAssert.throws(
        () => assertContinuity(value),
        /SC-COR-001 ordinary UI follow-up continuity/,
      );
    }
  },
);

function fresh() {
  return {
    priorRunId: "a",
    nativeThreadId: "native-a",
    projection: { runs: [{ id: "a" }, { id: "b", modelSelection: selectionB }] },
    trace: [
      {
        nativeThreadId: "native-a",
        method: "turn/start",
        input: "NATIVE_FRESH_B",
        instance: "B",
        model: selectionB.model,
        effort: "high",
        serviceTier: "default",
        collaborationModel: selectionB.model,
        collaborationEffort: "high",
      },
    ],
  };
}
NodeTest.test(
  "fresh admission requires captured selection and actual outbound provider fields",
  () => {
    NodeAssert.equal(assertFreshAdmission(fresh()).id, "b");
    for (const mutate of [
      (v) => {
        v.projection.runs[1].modelSelection = selectionA;
      },
      (v) => {
        v.projection.runs.splice(1, 0, { id: "requeued-steer", modelSelection: selectionA });
      },
      (v) => {
        v.trace[0].instance = "A";
      },
      (v) => {
        v.trace[0].model = selectionA.model;
      },
      (v) => {
        v.trace[0].effort = "low";
      },
      (v) => {
        v.trace[0].serviceTier = "unexpected-tier";
      },
      (v) => {
        delete v.trace[0].collaborationEffort;
      },
      (v) => {
        v.trace.push({ ...v.trace[0] });
      },
    ]) {
      const value = fresh();
      mutate(value);
      NodeAssert.throws(() => assertFreshAdmission(value));
    }
  },
);

NodeTest.test(
  "staged scenario imports its colocated support with the loader content-hash query",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jcue-staged-self-config-"));
    try {
      await NodeFSP.mkdir(NodePath.join(root, "support"));
      for (const [source, target] of [
        ["./scenarios/thread-self-configure.mjs", "scenario.mjs"],
        ["./thread-self-configure-support.mjs", "thread-self-configure-support.mjs"],
        ["./support/native-ui.mjs", "support/native-ui.mjs"],
      ])
        await NodeFSP.copyFile(new URL(source, import.meta.url), NodePath.join(root, target));
      const scenario = await loadScenario(NodePath.join(root, "scenario.mjs"));
      NodeAssert.equal(typeof scenario.run, "function");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "checkpoint fixture is a real linked checkout with isolated common storage",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "native-linked-fixture-"));
    try {
      const fixture = await installCheckpointWorktree(root);
      const git = (...args) =>
        NodeChildProcess.execFileSync("/usr/bin/git", ["-C", fixture.worktreePath, ...args], {
          encoding: "utf8",
        }).trim();
      NodeAssert.notEqual(fixture.gitDir, fixture.commonDir);
      NodeAssert.equal(fixture.commonDir, root + "/.git");
      NodeAssert.ok(fixture.gitDir.startsWith(root + "/.git/worktrees/"));
      NodeAssert.equal(git("rev-parse", "HEAD"), fixture.initialCommit);
      NodeAssert.equal(git("branch", "--show-current"), fixture.branch);
      NodeAssert.equal(git("status", "--porcelain"), "");
      NodeAssert.ok(
        git("worktree", "list", "--porcelain").includes("worktree " + fixture.worktreePath),
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "follow-up preference selects Chat settings inside the Settings modal and closes it via Close",
  async () => {
    const events = [];
    let section = "General";
    let followUpValue = "Queue";
    let modalOpen = false;
    const settingsDialog = {
      waitFor: async ({ state }) => {
        events.push(`dialog:${state}`);
        if (state === "visible") NodeAssert.equal(modalOpen, true);
        if (state === "hidden") NodeAssert.equal(modalOpen, false);
      },
      getByRole: (role, options) => {
        if (role === "navigation") {
          NodeAssert.deepEqual(options, { name: "Settings sections", exact: true });
          return {
            getByRole: (buttonRole, buttonOptions) => {
              NodeAssert.equal(buttonRole, "button");
              NodeAssert.deepEqual(buttonOptions, { name: "Chat", exact: true });
              return {
                click: async () => {
                  section = "Chat";
                  events.push("nav:Chat");
                },
              };
            },
          };
        }
        if (role === "combobox") {
          NodeAssert.deepEqual(options, { name: "Follow-up behavior", exact: true });
          return {
            click: async () => {
              NodeAssert.equal(section, "Chat", "Follow-up behavior lives in Chat settings");
              events.push("open:Follow-up behavior");
            },
            textContent: async () => ` ${followUpValue} `,
          };
        }
        if (role === "button") {
          NodeAssert.deepEqual(options, { name: "Close", exact: true });
          return {
            click: async () => {
              modalOpen = false;
              events.push("close:Settings");
            },
          };
        }
        throw new Error(`Unexpected settingsDialog role: ${role}`);
      },
    };
    const assertions = [];
    const dialog = await configureFollowUpBehavior(
      {
        assert: (condition, message) => {
          assertions.push({ condition, message });
          NodeAssert.ok(condition, message);
        },
        page: {
          getByRole: (role, options) => {
            if (role === "button") {
              NodeAssert.deepEqual(options, { name: "Settings", exact: true });
              return {
                click: async () => {
                  modalOpen = true;
                  events.push("open:Settings");
                },
              };
            }
            if (role === "dialog") {
              NodeAssert.deepEqual(options, { name: "Settings", exact: true });
              return settingsDialog;
            }
            if (role === "option") {
              NodeAssert.deepEqual(options, { name: "Steer", exact: true });
              return {
                click: async () => {
                  followUpValue = "Steer";
                  events.push("option:Steer");
                },
              };
            }
            throw new Error(`Unexpected page role: ${role}`);
          },
        },
      },
      "Steer",
    );
    await closeSettingsModal(dialog);
    NodeAssert.deepEqual(events, [
      "open:Settings",
      "dialog:visible",
      "nav:Chat",
      "open:Follow-up behavior",
      "option:Steer",
      "close:Settings",
      "dialog:hidden",
    ]);
    NodeAssert.deepEqual(assertions, [
      { condition: true, message: "Disposable UI follow-up preference is Steer" },
    ]);
  },
);
