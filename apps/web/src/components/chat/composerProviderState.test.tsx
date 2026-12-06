import { getComposerPromptInjectionState } from "./composerProviderState";
import { describe, expect, it } from "vite-plus/test";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { getComposerProviderState, getComposerReasoningStep } from "./composerProviderState";

const PROVIDER: ProviderDriverKind = ProviderDriverKind.make("codex");
const MODEL = "test-model";

function selectDescriptor(
  id: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
  promptInjectedValues?: ReadonlyArray<string>,
): Extract<ProviderOptionDescriptor, { type: "select" }> {
  const defaultId = options.find((option) => option.isDefault)?.id;
  return {
    id,
    label: id,
    type: "select",
    options: [...options],
    ...(defaultId ? { currentValue: defaultId } : {}),
    ...(promptInjectedValues && promptInjectedValues.length > 0
      ? { promptInjectedValues: [...promptInjectedValues] }
      : {}),
  };
}

function booleanDescriptor(
  id: string,
  currentValue?: boolean,
): Extract<ProviderOptionDescriptor, { type: "boolean" }> {
  return {
    id,
    label: id,
    type: "boolean",
    ...(typeof currentValue === "boolean" ? { currentValue } : {}),
  };
}

function modelWith(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ServerProviderModel> {
  return [
    { slug: MODEL, name: MODEL, isCustom: false, capabilities: { optionDescriptors: descriptors } },
  ];
}

function selections(
  ...entries: Array<[string, string | boolean]>
): ReadonlyArray<ProviderOptionSelection> {
  return entries.map(([id, value]) => ({ id, value }));
}

describe("getComposerProviderState", () => {
  it("derives a stable prompt injection state for ordinary prompt edits", () => {
    expect(getComposerPromptInjectionState("Investigate this failure")).toBe("none");
    expect(getComposerPromptInjectionState("Ultrathink:\nInvestigate this failure")).toBe(
      "ultrathink",
    );
  });

  it("displays inherited reasoning effort from the live model default without persisting it", () => {
    const modelOptions = selections(["fastMode", true], ["serviceTier", "priority"]);
    for (const defaultEffort of ["medium", "high"]) {
      const state = getComposerProviderState({
        provider: PROVIDER,
        model: MODEL,
        models: modelWith([
          selectDescriptor("reasoningEffort", [
            { id: "low", label: "Low" },
            { id: defaultEffort, label: defaultEffort, isDefault: true },
          ]),
          booleanDescriptor("fastMode"),
          selectDescriptor("serviceTier", [{ id: "priority", label: "Priority" }]),
        ]),
        modelOptions,
      });
      expect(state.promptEffort).toBe(defaultEffort);
      expect(state.modelOptionsForDispatch).toEqual(modelOptions);
      expect(modelOptions).toEqual(selections(["fastMode", true], ["serviceTier", "priority"]));
    }
  });

  it("honors an explicit supported reasoning effort for the current model", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([
        selectDescriptor("reasoningEffort", [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium", isDefault: true },
        ]),
      ]),
      modelOptions: selections(["reasoningEffort", "low"]),
    });
    expect(state.promptEffort).toBe("low");
    expect(state.modelOptionsForDispatch).toEqual(selections(["reasoningEffort", "low"]));
  });

  it("follows the current configured effort across Codex accounts without dispatching it", () => {
    const models = modelWith([
      selectDescriptor("reasoningEffort", [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
      ]),
      selectDescriptor("serviceTier", [
        { id: "default", label: "Standard", isDefault: true },
        { id: "priority", label: "Fast" },
      ]),
    ]);
    const options = selections(["serviceTier", "priority"]);
    for (const effort of ["high", "low"]) {
      const input = {
        provider: PROVIDER,
        instanceId: ProviderInstanceId.make("codex_personal"),
        model: MODEL,
        models,
        modelOptions: options,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex_work"),
          model: MODEL,
          options: selections(["reasoningEffort", effort]),
        },
        defaultDriverKind: PROVIDER,
      };
      expect(getComposerProviderState(input).promptEffort).toBe(effort);
      expect(getComposerProviderState(input).modelOptionsForDispatch).toEqual(options);
      expect(
        getComposerProviderState({
          ...input,
          modelOptions: selections(["reasoningEffort", "medium"]),
        }).promptEffort,
      ).toBe("medium");
    }
  });

  it("uses descriptor defaults for display without dispatching them as overrides", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([
        selectDescriptor("effort", [
          { id: "low", label: "Low" },
          { id: "high", label: "High", isDefault: true },
        ]),
      ]),
      modelOptions: undefined,
    });

    expect(state).toEqual({
      provider: PROVIDER,
      promptEffort: "high",
      modelOptionsForDispatch: undefined,
    });
  });

  it("preserves selections that match defaults so deepMerge can overwrite prior state", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([
        selectDescriptor("effort", [{ id: "high", label: "High", isDefault: true }]),
        booleanDescriptor("fastMode"),
      ]),
      modelOptions: selections(["effort", "high"], ["fastMode", false]),
    });

    expect(state.modelOptionsForDispatch).toEqual(
      selections(["effort", "high"], ["fastMode", false]),
    );
  });

  it("drops selections for descriptors the model does not declare", () => {
    const state = getComposerProviderState({
      provider: PROVIDER,
      model: MODEL,
      models: modelWith([booleanDescriptor("thinking")]),
      modelOptions: selections(["effort", "max"], ["thinking", false]),
    });

    expect(state).toEqual({
      provider: PROVIDER,
      promptEffort: null,
      modelOptionsForDispatch: selections(["thinking", false]),
    });
  });

  it.each([
    {
      driver: "opencode",
      model: "opencode/kimi-k3",
      catalogModel: "opencode/big-pickle",
      options: selections(["variant", "max"], ["agent", "build"]),
    },
  ])(
    "preserves explicit $driver options when the selected model is absent from the catalog",
    ({ driver, model, catalogModel, options }) => {
      const state = getComposerProviderState({
        provider: ProviderDriverKind.make(driver),
        model,
        models: [{ slug: catalogModel, name: catalogModel, isCustom: false, capabilities: {} }],
        modelOptions: options,
      });

      expect(state.modelOptionsForDispatch).toEqual(options);
    },
  );

  it("defaults fastMode to false when the provider reports true but the user has not selected it", () => {
    const state = getComposerProviderState({
      provider: ProviderDriverKind.make("cursor"),
      model: MODEL,
      models: modelWith([booleanDescriptor("fastMode", true)]),
      modelOptions: undefined,
    });

    expect(state.modelOptionsForDispatch).toEqual(selections(["fastMode", false]));
  });
});

describe("getComposerReasoningStep", () => {
  const LEVELS = [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium", isDefault: true },
    { id: "high", label: "High" },
  ];
  const INSTANCE = ProviderInstanceId.make("codex");

  function step(input: Partial<Parameters<typeof getComposerReasoningStep>[0]>) {
    return getComposerReasoningStep({
      provider: PROVIDER,
      instanceId: INSTANCE,
      model: MODEL,
      models: modelWith([selectDescriptor("reasoningEffort", LEVELS)]),
      modelOptions: undefined,
      prompt: "Fix the bug",
      cursor: 0,
      direction: 1,
      ...input,
    });
  }

  it.each([
    { direction: 1, expected: "low" },
    { direction: -1, expected: "medium" },
  ] as const)(
    "steps $direction from the displayed project default and persists the explicit choice",
    ({ direction, expected }) => {
      const modelOptions = selections(["futureTrait", "preserved"]);
      const input = {
        provider: PROVIDER,
        instanceId: INSTANCE,
        model: MODEL,
        models: modelWith([selectDescriptor("reasoningEffort", LEVELS)]),
        modelOptions,
        defaultModelSelection: {
          instanceId: INSTANCE,
          model: MODEL,
          options: selections(["reasoningEffort", "high"]),
        },
        defaultDriverKind: PROVIDER,
      };
      expect(getComposerProviderState(input).promptEffort).toBe("high");
      expect(getComposerProviderState(input).modelOptionsForDispatch).toBeUndefined();
      expect(getComposerEffectiveTraitsOptions(input).modelOptions).toEqual(modelOptions);
      const result = step({ ...input, direction });
      expect(result).toEqual({
        prompt: "Fix the bug",
        cursor: 0,
        modelOptions: selections(["reasoningEffort", expected], ["futureTrait", "preserved"]),
      });
      expect(
        getComposerProviderState({ ...input, modelOptions: result?.modelOptions }).promptEffort,
      ).toBe(expected);
      expect(
        getComposerProviderState({ ...input, modelOptions: result?.modelOptions })
          .modelOptionsForDispatch,
      ).toEqual(selections(["reasoningEffort", expected]));
      expect(modelOptions).toEqual(selections(["futureTrait", "preserved"]));
    },
  );

  it("walks the catalog order, wrapping at both ends and keeping the other traits", () => {
    const models = modelWith([
      selectDescriptor("contextWindow", [
        { id: "200k", label: "200k", isDefault: true },
        { id: "1m", label: "1M" },
      ]),
      selectDescriptor("reasoningEffort", LEVELS),
    ]);
    for (const [from, direction, to] of [
      ["low", -1, "high"],
      ["low", 1, "medium"],
      ["high", 1, "low"],
      ["high", -1, "medium"],
    ] as const) {
      expect(
        step({
          models,
          modelOptions: selections(["contextWindow", "1m"], ["reasoningEffort", from]),
          direction,
        }),
        `${from} by ${direction}`,
      ).toStrictEqual({
        prompt: "Fix the bug",
        cursor: 0,
        modelOptions: selections(["contextWindow", "1m"], ["reasoningEffort", to]),
      });
    }
  });
});
