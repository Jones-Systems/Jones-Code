import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { RoutingLaunchSelection, AccountRoutingUpdateInput } from "./accountRouting.ts";
import { ModelSelection } from "../modelSelection.ts";
import { OrchestratorMcpTarget } from "../orchestratorMcp.ts";
import { ExecutionEnvironmentCapabilities } from "../environment.ts";
import { OrchestrationV2ThreadLaunchInput } from "../orchestrationV2.ts";

const concreteLaunch = {
  commandId: "launch-account-routing",
  projectId: "project",
  title: "Start a task",
  modelSelection: { instanceId: "codex", model: "gpt-6.2-sol" },
  runtimeMode: "full-access",
  interactionMode: "default",
  workspaceStrategy: { type: "root" },
};

const decodeRoutingLaunch = Schema.decodeUnknownSync(RoutingLaunchSelection);
const decodeModel = Schema.decodeUnknownSync(ModelSelection);
const decodeDelegateTarget = Schema.decodeUnknownSync(OrchestratorMcpTarget);
const decodeUpdate = Schema.decodeUnknownSync(AccountRoutingUpdateInput);

const decodeLaunch = Schema.decodeUnknownSync(OrchestrationV2ThreadLaunchInput);
const decodeCapabilities = Schema.decodeUnknownSync(ExecutionEnvironmentCapabilities);
const { accountAutoRouting: _auto, ...legacyFields } = ExecutionEnvironmentCapabilities.fields;
const decodeLegacyCapabilities = Schema.decodeUnknownSync(Schema.Struct(legacyFields));

describe("automatic account routing compatibility", () => {
  it("accepts legacy explicit selections and decodes the launch-only intent", () => {
    expect(decodeLaunch(concreteLaunch)).toEqual(concreteLaunch);
    const accountRouting = { mode: "auto" };
    const launch = { ...concreteLaunch, accountRouting };
    expect(decodeLaunch(launch)).toEqual(launch);
    expect(() => decodeLaunch({ ...launch, modelSelection: { model: "gpt-6.2-sol" } })).toThrow();
    expect(() => decodeLaunch({ ...concreteLaunch, accountRouting: { mode: "rotate" } })).toThrow();
  });

  it("defaults old descriptions to no capability and preserves explicit advertisement", () => {
    expect(decodeCapabilities({}).accountAutoRouting).toBeUndefined();
    expect(decodeCapabilities({ accountAutoRouting: true }).accountAutoRouting).toBe(true);
    expect(decodeCapabilities({ accountAutoRouting: false }).accountAutoRouting).toBe(false);
    expect(decodeLegacyCapabilities({ accountAutoRouting: true })).toEqual(decodeCapabilities({}));
  });
});

it("decodes family intent only at the launch boundary and keeps concrete legacy selections", () => {
  const familySelection = { family: "codex", model: "test-model" };
  expect(decodeRoutingLaunch(familySelection)).toEqual(familySelection);
  const options = [{ id: "effort", value: "high" }];
  expect(
    decodeRoutingLaunch({
      driverKind: "claudeAgent",
      model: "test-model",
      options: { effort: "high" },
    }),
  ).toEqual({ family: "claudeAgent", model: "test-model", options });
  expect(decodeRoutingLaunch({ driverKind: "antigravity", model: "test-model" })).toEqual({
    family: "antigravity",
    model: "test-model",
  });
  expect(decodeRoutingLaunch({ ...familySelection, instanceId: "pinned-codex", options })).toEqual({
    instanceId: "pinned-codex",
    model: "test-model",
    options,
  });
  expect(() => decodeRoutingLaunch({ driverKind: "cursor", model: "test-model" })).toThrow();
  // The advertised schema requires only the model; decoding still needs an instance or a family.
  expect(() => decodeRoutingLaunch({ model: "test-model" })).toThrow();
  expect(() => decodeRoutingLaunch({ instanceId: 7, model: "test-model" })).toThrow();
  expect(() => decodeModel(familySelection)).toThrow();
  expect(decodeRoutingLaunch({ provider: "legacy-codex", model: "test-model" })).toEqual({
    instanceId: "legacy-codex",
    model: "test-model",
  });
  expect(
    decodeDelegateTarget({
      driverKind: "claudeAgent",
      model: "test-model",
      options: { effort: "high" },
    }),
  ).toMatchObject({ driverKind: "claudeAgent", options: [{ id: "effort", value: "high" }] });
});

it("requires an expected revision and accepts only supported routing families", () => {
  const update = {
    family: "codex",
    expectedRevision: 0,
    action: { type: "burn", label: "One", account: "alias" },
  };
  expect(decodeUpdate(update)).toEqual(update);
  expect(() => decodeUpdate({ ...update, expectedRevision: -1 })).toThrow();
  expect(() => decodeUpdate({ ...update, expectedRevision: undefined })).toThrow();
  const antigravityUpdate = { ...update, family: "antigravity" };
  expect(decodeUpdate(antigravityUpdate)).toEqual(antigravityUpdate);
  expect(() => decodeUpdate({ ...update, family: "cursor" })).toThrow();
});
