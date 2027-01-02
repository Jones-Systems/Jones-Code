import { assert, it } from "@effect/vitest";
import { OrchestratorMcpDelegateTaskInput } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_SECTIONS,
  t3AcpPromptWithInstructions,
} from "../server/orchestrationInstructions.ts";
import { JONES_CODE_ORCHESTRATION_SECTIONS } from "../server/jones/OrchestrationInstructions.ts";

const decodeDelegateTask = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);

it("composes the Jones instruction owner with compatible upstream routing", () => {
  assert.deepEqual(
    T3_CODE_ORCHESTRATION_SECTIONS.slice(0, JONES_CODE_ORCHESTRATION_SECTIONS.length),
    JONES_CODE_ORCHESTRATION_SECTIONS,
  );
  const injected = t3AcpPromptWithInstructions({
    prompt: "Inspect the linked checkout.",
    state: {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: true,
    },
  });
  for (const text of [
    "Ordinary coding tasks need no T3 tools",
    "Required unpublished commits and dependent work use their local base",
    "`t3_environment_link`",
    "`t3_thread_organize`",
    "Page tools write only on user request",
    "never a pairing code in chat",
  ]) {
    assert.include(injected, text);
  }
  assert.include(injected, T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim());
  // The embedded browser carries upstream's guidance unchanged, plus its preview-usage rule.
  assert.include(T3_CODE_BROWSER_TOOL_INSTRUCTIONS, "## T3 Code browser");
  assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Never use `preview_*` unasked");
  for (const removed of ["companion", "quarantine", "preview_recording_operation", "ChatGPT"]) {
    assert.notInclude(T3_CODE_BROWSER_TOOL_INSTRUCTIONS, removed);
    assert.notInclude(T3_CODE_ORCHESTRATION_INSTRUCTIONS, removed);
  }
});

it("routes actual owner actions to durable open input without plan mode or duplicate permissions", () => {
  for (const text of [
    "t3_request_user_response",
    "up to five brief Markdown questions",
    "put involved context in chat first",
    "Free text is always available",
    "omit choices unless real alternatives exist",
    'suffix its label with "(Recommended)"',
    "Apply this to native input tools too",
    "Do not invent a recommendation for action-status or action-result choices",
    "or a request with only one option",
    "Only claim it was created after acceptance",
    "Do not create a request for finished results",
    "never enter app/provider Plan mode",
    "Native permission prompts remain authoritative",
    "Codex may use native asynchronous user input",
  ]) {
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, text);
  }
});

it("routes separate-session delegation through delegate_task with valid workspace examples", () => {
  const instructions = T3_CODE_ORCHESTRATION_INSTRUCTIONS;
  assert.include(instructions, "runs in its own provider session and backing thread");
  assert.include(instructions, "including same-provider work such as Claude to Claude");
  assert.include(instructions, "asked for a separate session");
  assert.include(
    instructions,
    "when you are a Claude agent asked to make subagents, or the child should be a Claude agent, create app-owned `delegate_task` children with a Claude target even when a native Claude subagent tool supports the chosen model",
  );
  assert.include(instructions, "For other providers, prefer native subagent tools");
  assert.include(
    instructions,
    "It lists a short set of models per provider; pass `search` to find others.",
  );
  assert.include(instructions, "Only when the user asks for a standalone top-level thread");
  assert.notInclude(instructions, "For independent implementation or a PR stack");
  // The delegated examples must be inputs delegate_task actually accepts.
  const examples = [
    ...instructions.matchAll(
      /^- (?:New worktree|Existing worktree|Another project): `(\{"task".*\})`$/gm,
    ),
  ];
  assert.lengthOf(examples, 3);
  const decoded = examples.map(([, json]) => decodeDelegateTask(JSON.parse(json ?? "")));
  assert.deepEqual(
    decoded.map((input) => input.workspaceStrategy?.type),
    ["worktree", "existing_worktree", "worktree"],
  );
  // Only the cross-project example names a project, and it carries its own workspace.
  assert.deepEqual(
    decoded.map((input) => input.projectId !== undefined),
    [false, false, true],
  );
  assert.include(instructions, "Another project requires `workspaceStrategy`");
});

it("keeps ordinary thread navigation separate from delegated task ownership", () => {
  const instructions = T3_CODE_ORCHESTRATION_INSTRUCTIONS;
  assert.include(
    instructions,
    "it appears under Delegated tasks in this thread's Linked section and is managed with `task_status` and `task_cancel`",
  );
  assert.include(
    instructions,
    "create ordinary top-level T3 conversations with no parent link: they are not subagents, `task_status`/`task_cancel` cannot manage them, and this thread gains only a navigation-only Linked entry.",
  );
  assert.include(
    instructions,
    "Use them only when the user explicitly asks for standalone separate/new/top-level threads or conversations.",
  );
  assert.notInclude(instructions, "they never appear in this thread's Lineage");
});

it("distinguishes independent review from a guarded original-session follow-up", () => {
  const instructions = T3_CODE_ORCHESTRATION_INSTRUCTIONS;
  assert.include(instructions, "For an independent T3 delegated review round");
  assert.include(instructions, "use `t3_task_continue` with the source `taskId`");
  assert.include(instructions, "It resumes the original provider session or refuses");
  assert.include(instructions, "Acceptance is not proof of continuation");
  assert.include(instructions, "nativeSession.nativeSessionId");
  assert.include(instructions, "expectedNativeSessionId");
  assert.include(instructions, "Capture is not verified continuation");
  assert.include(instructions, "Repeat the same request and key to read current evidence");
  assert.include(instructions, "Do not use `t3_thread_send` on `childThreadId`");
  assert.notInclude(instructions, "For every T3 delegated review round");
});

it("carries handoff provenance and requires receiver acceptance before taking ownership", () => {
  const instructions = T3_CODE_ORCHESTRATION_INSTRUCTIONS;
  assert.include(
    instructions,
    "To continue or hand off work in another thread, use `t3_thread_handoff`",
  );
  assert.include(
    instructions,
    "origin title, full thread ID, environment name and ID, return route, goal, scope, status and sources",
  );
  assert.include(
    instructions,
    "Ownership stays offered until the receiving thread accepts with `t3_thread_link` action=accept",
  );
  assert.include(
    instructions,
    "when you receive one, accept it when you take the work on and report back by its return route",
  );
});

it("retains Jones identity and whole upstream-sized instruction segments", () => {
  const injected = t3AcpPromptWithInstructions({
    prompt: "Inspect the repository.",
    state: {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: true,
    },
  });
  assert.include(injected, "Jones Code interaction mode: Default");
  assert.include(injected, "## T3 Code browser");
  assert.include(injected, "Jones Code orchestration");
  for (const section of T3_CODE_ORCHESTRATION_SECTIONS)
    assert.isBelow(Buffer.byteLength(section), 4000);
});

it("reinjects ACP guidance only when mode or tool availability changes", () => {
  const prompt = "Continue.";
  const defaultState = {
    interactionMode: "default",
    hasT3Mcp: true,
    hasDeviceTools: false,
    hasBrowserTools: true,
  } as const;

  assert.equal(
    t3AcpPromptWithInstructions({ prompt, state: defaultState, previousState: defaultState }),
    prompt,
  );
  assert.include(
    t3AcpPromptWithInstructions({
      prompt,
      state: { ...defaultState, interactionMode: "plan" },
      previousState: defaultState,
    }),
    "Jones Code interaction mode: Plan",
  );
  const withoutMcp = t3AcpPromptWithInstructions({
    prompt,
    state: {
      interactionMode: "default",
      hasT3Mcp: false,
      hasDeviceTools: false,
      hasBrowserTools: true,
    },
  });
  assert.include(withoutMcp, "Jones Code interaction mode: Default");
  assert.notInclude(withoutMcp, "## T3 Code browser");
  assert.notInclude(withoutMcp, "Jones Code orchestration");
});

it("keeps compatible upstream delivery and cancellation rules", () => {
  for (const text of [
    "Follow a running delegate's `next` instruction",
    "Start no subagents unless your task says to",
    '`delivery: "file"`',
    "cancel it and start no replacement",
    "Use a PNG file and its path",
  ])
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, text);
});

it("inherits delegated modes unless the user explicitly asks for supervision", () => {
  assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "Omit `runtimeMode` and `interactionMode`");
  assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "`supervisionRequestedByUser: true`");
  assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "A role or read-only scope is not a reason");
  assert.include(
    T3_CODE_ORCHESTRATION_INSTRUCTIONS,
    "never add the flag automatically after a refusal",
  );
});

it("keeps ACP fallback guidance out of shared orchestration instructions and single-copy in ACP prompts", () => {
  const countAcpFallback = (text: string) => (text.match(/ACP fallback:/g) ?? []).length;
  assert.equal(countAcpFallback(T3_CODE_ORCHESTRATION_INSTRUCTIONS), 0);
  const injected = t3AcpPromptWithInstructions({
    prompt: "Inspect the repository.",
    state: {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: true,
    },
  });
  assert.equal(countAcpFallback(injected), 1);
});
