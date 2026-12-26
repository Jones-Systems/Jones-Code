import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  RoutingLaunchSelection,
  AccountRoutingDropReason,
  AccountRoutingUpdateInput,
  AccountRoutingAgentUpdateInput,
  AccountRoutingPreview,
} from "./accountRouting.ts";
import { ModelSelection } from "../modelSelection.ts";
import { OrchestratorMcpTarget } from "../orchestratorMcp.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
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
const decodeAgentUpdate = Schema.decodeUnknownSync(AccountRoutingAgentUpdateInput);
const decodePreview = Schema.decodeUnknownSync(AccountRoutingPreview);
const {
  candidateDrops: _drops,
  billingSafety: _billing,
  ...legacyPreviewFields
} = AccountRoutingPreview.fields;
const decodeLegacyPreview = Schema.decodeUnknownSync(Schema.Struct(legacyPreviewFields));

const decodeLaunch = Schema.decodeUnknownSync(OrchestrationV2ThreadLaunchInput);
const decodeCapabilities = Schema.decodeUnknownSync(ExecutionEnvironmentCapabilities);
const {
  accountAutoRouting: _auto,
  accountAutoRoutingWorktree: _worktree,
  ...legacyFields
} = ExecutionEnvironmentCapabilities.fields;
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
    expect(
      decodeCapabilities({ accountAutoRouting: true }).accountAutoRoutingWorktree,
    ).toBeUndefined();
    expect(
      decodeCapabilities({ accountAutoRoutingWorktree: true }).accountAutoRoutingWorktree,
    ).toBe(true);
    expect(
      decodeLegacyCapabilities({ accountAutoRouting: true, accountAutoRoutingWorktree: true }),
    ).toEqual(decodeCapabilities({}));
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

it("accepts billing actions in owner updates and rejects them in agent updates", () => {
  for (const action of [
    { type: "attest", accountKey: "account", expiresAt: "2026-06-12T00:00:00Z" },
    { type: "revokeAttestation", accountKey: "account" },
  ]) {
    const update = { family: "claudeAgent", expectedRevision: 3, action };
    expect(decodeUpdate(update)).toEqual(update);
    expect(() => decodeAgentUpdate(update)).toThrow();
  }
});

it("round-trips preview drop reasons without needing an unverified account key", () => {
  const preview = {
    eligible: false,
    selectedInstanceId: null,
    preferredAccounts: [],
    policyRevision: 0,
    familyEpoch: 0,
    ruleId: null,
    phaseIndex: null,
    reason: "noAllowance",
    nextReset: null,
    candidateDrops: [{ instanceId: "claude_umich", reason: "identityMissing" }],
  };
  expect(decodePreview(preview)).toEqual(preview);
  expect(decodeLegacyPreview(preview)).not.toHaveProperty("candidateDrops");
  const drop = { instanceId: "claude_umich", reason: "identityUnverified" };
  const detailed = { ...drop, detail: "a reason added later" };
  expect(decodePreview({ ...preview, candidateDrops: [detailed] }).candidateDrops).toEqual([
    detailed,
  ]);
  // Clients from before `detail` read the reason they know and ignore the rest.
  const earlierDrop = Schema.Struct({
    instanceId: ProviderInstanceId,
    reason: AccountRoutingDropReason,
  });
  expect(Schema.decodeUnknownSync(earlierDrop)(detailed)).toEqual(drop);
  const billingSafety = [
    {
      instanceId: "alias",
      accountKey: "digest",
      status: "unknown",
      attestationAllowed: true,
      paidOnVeto: true,
    },
  ];
  expect(decodePreview({ ...preview, billingSafety }).billingSafety).toEqual(billingSafety);
  // A server that learns billing from Claude adds its decision. One that attests omits it.
  const decided = [{ ...billingSafety[0], decision: "reported_off" }];
  expect(decodePreview({ ...preview, billingSafety: decided }).billingSafety).toEqual(decided);
  expect(decodeLegacyPreview({ ...preview, billingSafety })).not.toHaveProperty("billingSafety");
  expect(() =>
    decodePreview({ ...preview, billingSafety: [{ ...billingSafety[0], status: "invalid" }] }),
  ).toThrow();
});
