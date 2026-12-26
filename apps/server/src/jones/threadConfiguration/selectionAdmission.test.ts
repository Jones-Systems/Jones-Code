import { describe, expect, it } from "vite-plus/test";
import {
  ProjectId,
  ProviderThreadId,
  RunId,
  RunAttemptId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Run,
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { selectionAdmissionReason } from "./selectionAdmission.ts";
import { assert } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { executionProjection, selectionAheadOfQueuedPicks } from "./executionSelection.ts";

const instanceId = ProviderInstanceId.make("admission-codex");
const projectId = ProjectId.make("admission-project");
const selection: ModelSelection = { instanceId, model: "visible-model" };
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "synthetic",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-26T00:00:00.000Z",
  models: [
    {
      slug: selection.model,
      name: "Visible model",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          { id: "fastMode", label: "Fast", type: "boolean" },
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: [{ id: "medium", label: "Medium" }],
          },
        ],
      },
    },
    { slug: "hidden-model", name: "Hidden model", isCustom: false, capabilities: null },
    { slug: "custom-model", name: "Custom model", isCustom: true, capabilities: null },
    { slug: "no-options", name: "No options", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};
const settings: Parameters<typeof selectionAdmissionReason>[0]["settings"] = {
  projectSettingsOverrides: {},
  providerModelPreferences: {
    [instanceId]: { hiddenModels: ["hidden-model", "custom-model"], modelOrder: [] },
  },
};

function admit(overrides: Partial<Parameters<typeof selectionAdmissionReason>[0]> = {}) {
  return selectionAdmissionReason({
    providers: [provider],
    selection,
    settings,
    projectId,
    ...overrides,
  });
}

describe("selection admission", () => {
  it.each([
    { name: "missing", providers: [] },
    { name: "disabled", providers: [{ ...provider, enabled: false }] },
    { name: "uninstalled", providers: [{ ...provider, installed: false }] },
    {
      name: "another instance",
      providers: [{ ...provider, instanceId: ProviderInstanceId.make("another-codex") }],
    },
  ])("rejects a $name provider before model or option validation", ({ providers }) => {
    expect(
      admit({
        providers,
        selection: { ...selection, model: "missing", options: [{ id: "unknown", value: true }] },
      }),
    ).toBe("provider_unavailable");
  });

  it("rejects an explicit project disable before model validation", () => {
    expect(
      admit({
        selection: { ...selection, model: "missing" },
        settings: {
          ...settings,
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
          },
        },
      }),
    ).toBe("provider_unavailable");
  });

  it("accepts an explicit project enable and ignores other projects' disables", () => {
    expect(
      admit({
        settings: {
          ...settings,
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
            [ProjectId.make("other-project")]: {
              providerInstances: { [instanceId]: { enabled: false } },
            },
          },
        },
      }),
    ).toBeNull();
  });

  it.each(["hidden-model", "missing", "VISIBLE-MODEL"])(
    "rejects an ordinary hidden or inexact model: %s",
    (model) => {
      expect(admit({ selection: { ...selection, model } })).toBe("invalid_selection");
    },
  );

  it("accepts a hidden custom model", () => {
    expect(admit({ selection: { ...selection, model: "custom-model" } })).toBeNull();
  });

  it.each([
    {
      options: [
        { id: "fastMode", value: true },
        { id: "fastMode", value: false },
      ],
    },
    { options: [{ id: "unknown", value: true }] },
    { options: [{ id: "fastMode", value: "true" }] },
    { options: [{ id: "effort", value: true }] },
    { options: [{ id: "effort", value: "high" }] },
  ] satisfies Array<{ options: NonNullable<ModelSelection["options"]> }>)(
    "rejects duplicate, unknown or invalid option values: $options",
    ({ options }) => {
      expect(admit({ selection: { ...selection, options } })).toBe("invalid_selection");
    },
  );

  it.each([
    { options: undefined },
    { options: [] },
    { options: [{ id: "fastMode", value: false }] },
    {
      options: [
        { id: "fastMode", value: true },
        { id: "effort", value: "medium" },
      ],
    },
  ] satisfies Array<{ options: ModelSelection["options"] }>)(
    "accepts valid or omitted options: $options",
    ({ options }) => {
      expect(
        admit({
          selection: { ...selection, ...(options === undefined ? {} : { options }) },
        }),
      ).toBeNull();
    },
  );

  it("accepts models without descriptors only when options are omitted", () => {
    expect(admit({ selection: { ...selection, model: "no-options" } })).toBeNull();
    expect(
      admit({
        selection: {
          ...selection,
          model: "no-options",
          options: [{ id: "fastMode", value: true }],
        },
      }),
    ).toBe("invalid_selection");
  });

  it("accepts visible models when model preferences are absent", () => {
    expect(admit({ settings: { ...settings, providerModelPreferences: null } })).toBeNull();
  });
});

describe("execution selection", () => {
  const inEffect: ModelSelection = { instanceId: ProviderInstanceId.make("claude"), model: "opus" };
  const picked: ModelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
  const queuedAt = DateTime.makeUnsafe("2026-11-10T10:00:00Z");
  const later = DateTime.makeUnsafe("2026-11-10T10:00:01Z");

  describe("selectionAheadOfQueuedPicks", () => {
    it("takes the selection in effect when the saved default is a queued pick", () => {
      assert.deepEqual(
        selectionAheadOfQueuedPicks({ modelSelection: picked, updatedAt: queuedAt }, inEffect, [
          { modelSelection: picked, requestedAt: queuedAt },
        ]),
        inEffect,
      );
    });

    it("keeps a default saved after the pick was queued", () => {
      assert.deepEqual(
        selectionAheadOfQueuedPicks({ modelSelection: picked, updatedAt: later }, inEffect, [
          { modelSelection: picked, requestedAt: queuedAt },
        ]),
        picked,
      );
    });

    it("keeps the saved default when no queued pick carries it", () => {
      assert.deepEqual(
        selectionAheadOfQueuedPicks({ modelSelection: picked, updatedAt: queuedAt }, inEffect, [
          { modelSelection: inEffect, requestedAt: queuedAt },
        ]),
        picked,
      );
      assert.deepEqual(
        selectionAheadOfQueuedPicks({ modelSelection: picked, updatedAt: queuedAt }, inEffect, []),
        picked,
      );
    });
  });

  it("uses the captured starting run ahead of saved settings and earlier execution", () => {
    const providerThreadId = ProviderThreadId.make("starting-native-owner");
    const captured = {
      id: RunId.make("starting"),
      activeAttemptId: RunAttemptId.make("starting-attempt"),
      ordinal: 2,
      providerThreadId,
      modelSelection: inEffect,
      providerInstanceId: inEffect.instanceId,
      status: "starting",
      startedAt: null,
    } as unknown as OrchestrationV2Run;
    const prior = {
      ...captured,
      id: RunId.make("prior"),
      ordinal: 1,
      status: "completed",
      startedAt: queuedAt,
    } as OrchestrationV2Run;
    const projection = {
      thread: {
        id: ThreadId.make("frozen-selection"),
        modelSelection: picked,
        providerInstanceId: picked.instanceId,
        activeProviderThreadId: providerThreadId,
      } as OrchestrationV2AppThread,
      providerThreads: [
        {
          id: providerThreadId,
          providerInstanceId: inEffect.instanceId,
        } as OrchestrationV2ProviderThread,
      ],
      runs: [prior, captured],
    };
    assert.deepEqual(executionProjection(projection).thread.modelSelection, inEffect);
    assert.deepEqual(
      executionProjection({
        ...projection,
        runs: [prior, { ...captured, status: "queued", modelSelection: picked }],
      }).thread.modelSelection,
      inEffect,
    );
    assert.deepEqual(projection.thread.modelSelection, picked);
  });
});
