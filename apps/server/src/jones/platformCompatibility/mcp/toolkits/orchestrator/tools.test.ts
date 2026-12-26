import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";

import { OrchestratorToolkit } from "../../../../../mcp/toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "../../../../../mcp/toolkits/project/tools.ts";

const CreateThreadsTool = OrchestratorToolkit.tools.create_threads;
const DelegateTaskTool = OrchestratorToolkit.tools.delegate_task;
const ThreadUpdateTool = OrchestratorToolkit.tools.t3_thread_update;

describe("orchestrator MCP tool guidance", () => {
  it("discovers self settlement with a required replay key and no target selector", () => {
    const tool = OrchestratorToolkit.tools["t3_thread_settle"];
    assert.isDefined(tool);
    const schema = Tool.getJsonSchema(tool) as {
      readonly properties?: Readonly<Record<string, unknown>>;
      readonly required?: ReadonlyArray<string>;
    };
    assert.deepEqual(Object.keys(schema.properties ?? {}), [
      "projectRemaining",
      "answer",
      "clientRequestId",
    ]);
    assert.deepEqual(schema.required, ["clientRequestId"]);
    assert.include(JSON.stringify(schema), "Complete, self-contained Markdown answer");
    assert.include(tool.description ?? "", "Pass answer only when the owner asked a question");
    assert.include(tool.description ?? "", "checkpoint");
  });

  it("routes separate-session delegation to delegate_task and keeps launches standalone", () => {
    const delegateSchema = JSON.stringify(Tool.getJsonSchema(DelegateTaskTool));
    assert.include(delegateSchema, '"workspaceStrategy"');
    assert.include(delegateSchema, '"supervisionRequestedByUser"');
    assert.include(
      DelegateTaskTool.description ?? "",
      "Omit runtimeMode and interactionMode to inherit yours",
    );
    assert.include(
      DelegateTaskTool.description ?? "",
      "only when the user asked for a supervised child",
    );
    assert.include(delegateSchema, '"existing_worktree"');
    assert.include(delegateSchema, '"worktreePath"');
    assert.notInclude(delegateSchema, '"root"');
    const delegate = DelegateTaskTool.description ?? "";
    assert.include(delegate, "its own provider session");
    assert.include(delegate, "Delegated tasks");
    assert.include(delegate, "Do not use t3_thread_launch or create_threads for delegated work");
    assert.include(delegateSchema, '"projectId"');
    assert.include(delegate, "also set projectId; that requires workspaceStrategy");
    assert.include(
      delegate,
      "including a Claude agent asked to make subagents, always use this with a Claude target rather than a native Claude subagent tool, even when that tool supports the chosen model",
    );
    assert.include(delegate, "For other providers, prefer native subagent tools");
    assert.include(
      CreateThreadsTool.description ?? "",
      "Claude child work always uses delegate_task, even when a native Claude subagent tool supports the chosen model",
    );
    assert.include(
      CreateThreadsTool.description ?? "",
      "For other providers, prefer native subagents",
    );
    assert.include(CreateThreadsTool.description ?? "", "no parent link");
    assert.include(
      OrchestratorToolkit.tools.orchestrator_capabilities.description ?? "",
      "delegate_task with workspaceStrategy",
    );
    const launch = ProjectToolkit.tools.t3_thread_launch.description ?? "";
    assert.include(launch, "only when the user requests a standalone top-level thread");
    assert.include(launch, "use delegate_task");
    assert.notInclude(launch, "requests independent work");
  });

  it("keeps compact catalog search alongside environment selection and workspace guidance", () => {
    const tool = OrchestratorToolkit.tools.orchestrator_capabilities;
    const schema = Tool.getJsonSchema(tool) as {
      readonly properties?: Readonly<Record<string, unknown>>;
    };
    // Upstream adds refresh to re-probe provider model catalogs.
    assert.hasAllKeys(schema.properties ?? {}, ["environmentId", "search", "refresh"]);
    assert.include(tool.description ?? "", "omittedModels");
    assert.include(tool.description ?? "", "pass search");
    assert.include(tool.description ?? "", "delegate_task with workspaceStrategy");
  });

  it("publishes thread metadata actions from an object-root schema", () => {
    const schema = Tool.getJsonSchema(ThreadUpdateTool) as {
      readonly type?: unknown;
      readonly properties?: Readonly<Record<string, unknown>>;
    };

    assert.equal(schema.type, "object");
    assert.hasAllKeys(schema.properties ?? {}, [
      "environmentId",
      "threadId",
      "action",
      "title",
      "clientRequestId",
    ]);
    assert.notProperty(schema.properties ?? {}, "pullRequest");
    assert.include(ThreadUpdateTool.description ?? "", "Workspace and branch cannot change here.");
  });

  it("keeps the action and field check on the tool's own input schema", () => {
    const decode = Schema.decodeUnknownExit(ThreadUpdateTool.parametersSchema);
    const pullRequest = {
      repository: "Jones-Systems/Jones-Code",
      number: 1,
      url: "https://github.com/Jones-Systems/Jones-Code/pull/1",
    };
    // Pull request linking moved to the pull request toolkit's own tools.
    const rejected: ReadonlyArray<unknown> = [
      { action: "rename" },
      { action: "regenerate_title", title: "Title" },
      { action: "block_thread_messages", title: "Title" },
      { action: "allow_thread_messages", title: "Title" },
      { action: "link_pull_request", pullRequest },
      { action: "unlink_pull_request" },
    ];
    for (const input of rejected) {
      assert.isTrue(decode(input)._tag === "Failure", JSON.stringify(input));
    }
    const accepted: ReadonlyArray<unknown> = [
      { action: "rename", title: "Title" },
      { environmentId: "environment-1", action: "rename", title: "Title" },
      { action: "regenerate_title" },
      { action: "block_thread_messages" },
      { action: "allow_thread_messages" },
    ];
    for (const input of accepted) {
      assert.isTrue(decode(input)._tag === "Success", JSON.stringify(input));
    }
  });
});
