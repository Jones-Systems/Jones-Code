import { ComposerEffortColumn } from "../../components/chat/ComposerModelEffort";
import "~/index.css";
import { act, render as renderTest, type Screen } from "../../../test/render";
import { createRef, useRef, useState, type ComponentProps } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ComposerShortcutRails } from "./ComposerShortcutPlate";
import { ProviderInstanceShortcuts } from "./ProviderInstanceShortcuts";
import { ReasoningEffortShortcuts } from "./ReasoningEffortShortcuts";
import { useComposerShortcutRails } from "./composerShortcutRails";
import {
  ComposerLayout,
  ComposerLayoutLane,
  ComposerLayoutHeadline,
  ComposerLayoutFooter,
  ComposerLayoutBody,
  ComposerLayoutActions,
  composerLayoutPromptClassName,
  composerLayoutPlaceholderClassName,
} from "./ComposerLayout";
import {
  ComposerSurface,
  composerMainSurfaceClassName,
} from "../../components/chat/ComposerSurface";
import { ComposerControl } from "../../components/chat/ComposerControl";
import { ComposerPrimaryActions } from "../../components/chat/ComposerPrimaryActions";
import { DraftHeroProjectHeading } from "../../components/chat/DraftHeroProjectHeading";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../../components/ComposerPromptEditorTiptap";
import {
  useTraitsSelection,
  readPromptUltrathink,
  type TraitsPersistence,
} from "../../components/chat/TraitsPicker";
import { getComposerEffectiveTraitsOptions } from "../../components/chat/composerProviderState";

const instanceId = ProviderInstanceId.make("reasoning-test");
const draftId = DraftId.make("reasoning-test-draft");
const effort: Extract<ProviderOptionDescriptor, { type: "select" }> = {
  id: "reasoningEffort",
  label: "Reasoning effort",
  type: "select",
  options: [
    { id: "low", label: "Quick" },
    { id: "high", label: "Deep", isDefault: true },
    { id: "max", label: "Maximum" },
  ],
};
const fast: ProviderOptionDescriptor = { id: "fastMode", label: "Fast", type: "boolean" };
const claude: Extract<ProviderOptionDescriptor, { type: "select" }> = {
  ...effort,
  id: "effort",
  options: [
    { id: "high", label: "High", isDefault: true },
    { id: "ultrathink", label: "Ultrathink" },
  ],
  promptInjectedValues: ["ultrathink"],
};
let container: HTMLDivElement;
let root: Screen;
let onPromptChange = vi.fn<(prompt: string) => void>();
let fontsReadyPromise: Promise<FontFaceSet> | undefined;

async function ensureViewport(width: number, height: number) {
  if (innerWidth === width && innerHeight === height) return;
  await page.viewport(width, height);
}

function disableTestEffects(): Disposable {
  const style = document.createElement("style");
  style.textContent =
    "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; animation-duration: 0s !important; animation-delay: 0s !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }";
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

async function render(
  overrides: Partial<
    Omit<ComponentProps<typeof ReasoningEffortShortcuts>, keyof TraitsPersistence>
  > & { prompt?: string } = {},
  descriptors: ReadonlyArray<ProviderOptionDescriptor> = [effort, fast],
  withMenu = false,
) {
  const props = {
    provider: ProviderDriverKind.make("opencode"),
    instanceId,
    draftId,
    model: "test-model",
    models: [
      {
        slug: "test-model",
        name: "Test",
        isCustom: false,
        capabilities: { optionDescriptors: descriptors },
      },
    ],
    modelOptions: [{ id: "fastMode", value: true }],
    promptUltrathink: readPromptUltrathink(overrides.prompt ?? ""),
    onPromptEdit: (edit: (prompt: string) => string) =>
      onPromptChange(edit(overrides.prompt ?? "")),
    visible: true,
    ...overrides,
  };
  await act(
    async () =>
      await root.rerender(
        <>
          <ReasoningEffortShortcuts {...props} />
          {withMenu ? (
            <div data-model-picker-effort>
              <ComposerEffortColumn traits={props} />
            </div>
          ) : null}
        </>,
      ),
  );
}

function buttons() {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('[role="group"] button'));
}

async function click(label: string) {
  const button = buttons().find((button) => button.textContent === label);
  expect(button).toBeDefined();
  await act(() => button?.click());
}

function selectedLabel() {
  return container.querySelector('[aria-pressed="true"]')?.textContent;
}

function currentOptions(id = instanceId) {
  return useComposerDraftStore.getState().stickyModelSelectionByProvider[id]?.options;
}

async function setupTest(realLayout = false): Promise<AsyncDisposable> {
  let initialized = false;
  let ownedContainer: HTMLDivElement | undefined;
  const effects = disableTestEffects();
  async function cleanup() {
    const screen = initialized ? root : undefined;
    try {
      await act(() => screen?.unmount());
    } finally {
      try {
        await screen?.[Symbol.asyncDispose]();
      } finally {
        ownedContainer?.remove();
        effects[Symbol.dispose]();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    }
  }
  try {
    onPromptChange = vi.fn();
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      stickyModelSelectionByProvider: {},
      stickyActiveProvider: null,
    });
    if (!realLayout) {
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      );
    }
    ownedContainer = container = document.createElement("div");
    document.body.append(container);
    root = await renderTest(null, { container: container, router: false });
    initialized = true;

    return { [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

describe("reasoning effort shortcuts", () => {
  it("uses current model defaults and preserves other saved options in draft and sticky selection", async () => {
    await using _fixture = await setupTest();
    await render({
      modelOptions: [
        { id: "fastMode", value: true },
        { id: "futureTrait", value: "saved" },
      ],
    });
    expect(buttons().map((button) => button.textContent)).toEqual(["Low", "High", "Max"]);
    expect(selectedLabel()).toBe("High");
    await click("Max");
    const state = useComposerDraftStore.getState();
    const selection = state.stickyModelSelectionByProvider[instanceId];
    expect(selection).toEqual({
      instanceId,
      model: "test-model",
      options: [
        { id: "reasoningEffort", value: "max" },
        { id: "fastMode", value: true },
        { id: "futureTrait", value: "saved" },
      ],
    });
    expect(Object.values(state.draftsByThreadKey)[0]?.modelSelectionByProvider[instanceId]).toEqual(
      selection,
    );
    await render({ modelOptions: selection?.options });
    expect(selectedLabel()).toBe("Max");
    expect(buttons()[2]?.title).toBe("Maximum");
  });

  it.each(["effort", "variant", "reasoning"])(
    "selects the %s descriptor without exposing unrelated selectors",
    async (id) => {
      await using _fixture = await setupTest();
      await render({}, [
        { ...effort, id },
        { id: "agent", label: "Agent", type: "select", options: [{ id: "build", label: "Build" }] },
      ]);
      await click("Low");
      expect(currentOptions()).toContainEqual({ id, value: "low" });
      expect(container.textContent).not.toContain("Build");
    },
  );

  it("uses agent-declared reasoning after a session-mode descriptor", async () => {
    await using _fixture = await setupTest();
    await render({}, [
      { ...effort, id: "mode", label: "Session mode", options: [{ id: "code", label: "Code" }] },
      { ...effort, id: "thought_level", role: "reasoning" },
    ]);
    await click("Low");
    expect(currentOptions()).toContainEqual({ id: "thought_level", value: "low" });
    expect(currentOptions()?.some((option) => option.id === "mode")).toBe(false);
  });

  it("selects every actual effort choice and keeps unknown metadata labels in full", async () => {
    await using _fixture = await setupTest();
    const options = [
      { id: "none", label: "None" },
      { id: "minimal", label: "Minimal" },
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium", isDefault: true },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra High" },
      { id: "max", label: "Maximum" },
      { id: "ultrathink", label: "Ultrathink" },
      { id: "adaptive", label: "Adaptive model supplied effort" },
    ];
    const descriptor = { ...effort, options };
    const labels = [
      "Off",
      "Min",
      "Low",
      "Med",
      "High",
      "XH",
      "Max",
      "Ultra",
      "Adaptive model supplied effort",
    ];
    await render({}, [descriptor]);
    expect(buttons().map((button) => button.textContent)).toEqual(labels);
    for (const [index, option] of options.entries()) {
      await click(labels[index]!);
      expect(currentOptions()).toEqual([
        { id: "reasoningEffort", value: option.id },
        { id: "fastMode", value: true },
      ]);
      await render({ modelOptions: currentOptions() }, [descriptor]);
      expect(selectedLabel()).toBe(labels[index]);
    }
  });

  it("inherits the same configured Codex default as the menu without persisting it until selected", async () => {
    await using _fixture = await setupTest();
    const resolved = getComposerEffectiveTraitsOptions({
      provider: ProviderDriverKind.make("codex"),
      instanceId,
      model: "gpt-6.2-sol",
      models: familyModels,
      modelOptions: undefined,
      defaultModelSelection: {
        instanceId,
        model: "gpt-6.2-sol",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
      defaultDriverKind: ProviderDriverKind.make("codex"),
    });
    await render({
      ...resolved,
      provider: ProviderDriverKind.make("codex"),
      model: "gpt-6.2-sol",
      models: familyModels,
    });
    expect(selectedLabel()).toBe("Medium");
    expect(currentOptions()).toBeUndefined();
    await act(() => familyButton("GPT-6.2 Sol, High reasoning").click());
    expect(currentOptions()).toContainEqual({ id: "reasoningEffort", value: "high" });
  });

  it("follows the selected instance and model catalog without offering prior model choices", async () => {
    await using _fixture = await setupTest();
    const otherInstance = ProviderInstanceId.make("other-reasoning-instance");
    await render();
    await click("Low");
    await render({
      instanceId: otherInstance,
      model: "other-model",
      modelOptions: undefined,
      models: [
        {
          slug: "other-model",
          name: "Other",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              { ...effort, options: [{ id: "xhigh", label: "Extra high", isDefault: true }] },
            ],
          },
        },
      ],
    });
    expect(buttons().map((button) => button.textContent)).toEqual(["XH"]);
    await click("XH");
    expect(currentOptions()).toContainEqual({ id: "reasoningEffort", value: "low" });
    expect(useComposerDraftStore.getState().stickyModelSelectionByProvider[otherInstance]).toEqual({
      instanceId: otherInstance,
      model: "other-model",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    });
    await render({ modelOptions: currentOptions() });
    expect(selectedLabel()).toBe("Low");
  });

  it("hides unsupported models and unavailable OpenCode metadata", async () => {
    await using _fixture = await setupTest();
    await render({}, [fast]);
    expect(buttons()).toEqual([]);
    await render({ model: "missing-model" });
    expect(buttons()).toEqual([]);
    await render({
      provider: ProviderDriverKind.make("opencode"),
      models: [],
      modelOptions: [{ id: "variant", value: "max" }],
    });
    expect(buttons()).toEqual([]);
    expect(currentOptions()).toBeUndefined();
  });

  it("inserts and removes the prompt-injected prefix in the descriptor fallback without persisting prompt-injected values", async () => {
    await using _fixture = await setupTest();
    await render({ prompt: "Explain" }, [claude]);
    await click("Ultra");
    expect(onPromptChange).toHaveBeenLastCalledWith("Ultrathink:\nExplain");
    expect(currentOptions()).toBeUndefined();
    await render({ prompt: "Ultrathink:\nExplain" }, [claude]);
    expect(selectedLabel()).toBe("Ultra");
    await click("High");
    expect(onPromptChange).toHaveBeenLastCalledWith("Explain");
    expect(currentOptions()).toContainEqual({ id: "effort", value: "high" });
  });

  it("locks effort when ultrathink remains in the prompt body", async () => {
    await using _fixture = await setupTest();
    await render({ prompt: "Please ultrathink about this" }, [claude]);
    expect(buttons().every((button) => button.disabled)).toBe(true);
    await click("High");
    await click("Ultra");
    expect(onPromptChange).not.toHaveBeenCalled();
    expect(currentOptions()).toBeUndefined();
  });

  it("guards prompt injection in the shared handler even when invoked outside a disabled control", async () => {
    await using _fixture = await setupTest();
    function AttemptInjection() {
      const traits = useTraitsSelection({
        provider: ProviderDriverKind.make("claudeAgent"),
        instanceId,
        draftId,
        model: "test-model",
        models: [
          {
            slug: "test-model",
            name: "Test",
            isCustom: false,
            capabilities: { optionDescriptors: [claude] },
          },
        ],
        promptUltrathink: readPromptUltrathink("Explain"),
        onPromptEdit: (edit) => onPromptChange(edit("Explain")),
        allowPromptInjectedEffort: false,
      });
      return (
        <button onClick={() => traits.changeSelect(claude, "ultrathink")}>Attempt injection</button>
      );
    }
    await act(async () => await root.rerender(<AttemptInjection />));
    await act(() => container.querySelector("button")?.click());
    expect(onPromptChange).not.toHaveBeenCalled();
    expect(currentOptions()).toBeUndefined();
    await render({ allowPromptInjectedEffort: false }, [claude]);
    expect(buttons().find((button) => button.textContent === "Ultra")?.disabled).toBe(true);
  });

  it("retains the measurable group while hidden and blocks activation until the parent restores it", async () => {
    await using _fixture = await setupTest();
    const groupRef = createRef<HTMLDivElement>();
    await render({ visible: false, groupRef });
    const group = groupRef.current;
    expect(group).toBe(container.querySelector('[role="group"]'));
    expect(group?.style.visibility).toBe("hidden");
    expect(group?.hasAttribute("inert")).toBe(true);
    expect(buttons().every((button) => button.disabled && button.tabIndex === -1)).toBe(true);
    const button = buttons()[0]!;
    button.disabled = false;
    await act(() => button.click());
    expect(currentOptions()).toBeUndefined();
    await render({ visible: true, groupRef });
    expect(groupRef.current).toBe(group);
    expect(group?.style.visibility).toBe("visible");
    expect(group?.hasAttribute("inert")).toBe(false);
    await click("Low");
    expect(currentOptions()).toContainEqual({ id: "reasoningEffort", value: "low" });
  });

  it("keeps actual menu and shortcut selections in parity through both directions", async () => {
    await using _fixture = await setupTest();
    await render({}, [effort, fast], true);
    await click("Low");
    await render({ modelOptions: currentOptions() }, [effort, fast], true);
    const lowItem = Array.from(document.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (item) => item.textContent?.startsWith("Quick"),
    );
    expect(lowItem?.getAttribute("aria-checked")).toBe("true");
    const maxItem = Array.from(document.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (item) => item.textContent?.startsWith("Maximum"),
    );
    expect(maxItem).toBeDefined();
    await act(async () => maxItem?.click());
    expect(currentOptions()).toEqual([
      { id: "reasoningEffort", value: "max" },
      { id: "fastMode", value: true },
    ]);
    await render({ modelOptions: currentOptions() }, [effort, fast], true);
    expect(selectedLabel()).toBe("Max");
    const selectedItem = Array.from(document.querySelectorAll<HTMLElement>('[role="radio"]')).find(
      (item) =>
        item.getAttribute("aria-checked") === "true" && item.textContent?.startsWith("Maximum"),
    );
    expect(selectedItem).toBeDefined();
  });
});

const familyEffort = {
  ...effort,
  options: [
    { id: "medium", label: "Medium" },
    { id: "high", label: "High", isDefault: true },
    { id: "xhigh", label: "Extra High" },
  ],
};
const familyModels = [
  {
    slug: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    isCustom: false,
    capabilities: { optionDescriptors: [familyEffort, fast] },
  },
  {
    slug: "gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    isCustom: false,
    capabilities: { optionDescriptors: [familyEffort, fast] },
  },
];

function familyButton(name: string) {
  const button = buttons().find((candidate) => candidate.getAttribute("aria-label") === name);
  expect(button).toBeDefined();
  return button!;
}

it("selects a model and effort together on the current account, retaining same-model traits", async () => {
  await using _fixture = await setupTest();
  const onProviderModelSelect = vi.fn();
  const props = {
    provider: ProviderDriverKind.make("codex"),
    models: familyModels,
    model: "gpt-6.2-sol",
    onProviderModelSelect,
  };
  await render(props);
  expect(buttons().map((button) => button.textContent)).toEqual([
    "Medium",
    "High",
    "Extra High",
    "Medium",
    "High",
    "Extra High",
  ]);
  expect(familyButton("GPT-6.2 Sol, High reasoning").getAttribute("aria-pressed")).toBe("true");
  expect(familyButton("GPT-6.3 Astra, High reasoning").getAttribute("aria-pressed")).toBe("false");
  await act(() => familyButton("GPT-6.2 Sol, Medium reasoning").click());
  expect(currentOptions()).toEqual([
    { id: "reasoningEffort", value: "medium" },
    { id: "fastMode", value: true },
  ]);
  expect(onProviderModelSelect).not.toHaveBeenCalled();
  await act(() => familyButton("GPT-6.3 Astra, Extra High reasoning").click());
  expect(onProviderModelSelect).toHaveBeenCalledExactlyOnceWith(instanceId, "gpt-6.3-astra", {
    effort: { id: "reasoningEffort", value: "xhigh" },
  });
  expect(currentOptions()).toContainEqual({ id: "reasoningEffort", value: "medium" });
  await render({
    ...props,
    model: "gpt-6.3-astra",
    modelOptions: [{ id: "reasoningEffort", value: "xhigh" }],
  });
  expect(familyButton("GPT-6.3 Astra, Extra High reasoning").getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(familyButton("GPT-6.2 Sol, Extra High reasoning").getAttribute("aria-pressed")).toBe(
    "false",
  );
});

it("keeps missing families and unsupported efforts disabled, and enforces model locks and rail hiding", async () => {
  await using _fixture = await setupTest();
  const onProviderModelSelect = vi.fn();
  const props = {
    provider: ProviderDriverKind.make("codex"),
    model: "missing",
    models: [familyModels[0]!],
    onProviderModelSelect,
  };
  await render(props);
  expect(familyButton("GPT-6.3 Astra, Medium reasoning").disabled).toBe(true);
  expect(familyButton("GPT-6.3 Astra, Medium reasoning").title).toContain("isn't available");
  expect(familyButton("GPT-6.2 Sol, Medium reasoning").disabled).toBe(false);
  await render({ ...props, getModelDisabledReason: () => "Session model is locked" });
  expect(buttons().every((button) => button.disabled)).toBe(true);
  await act(() => familyButton("GPT-6.2 Sol, Medium reasoning").click());
  expect(onProviderModelSelect).not.toHaveBeenCalled();
  await render({ ...props, visible: false });
  const button = familyButton("GPT-6.2 Sol, Medium reasoning");
  button.disabled = false;
  await act(() => button.click());
  expect(onProviderModelSelect).not.toHaveBeenCalled();
});

it("preserves Claude body locks and strips the prefix on same- and cross-model effort choices", async () => {
  await using _fixture = await setupTest();
  const descriptor = { ...familyEffort, id: "effort", promptInjectedValues: ["ultrathink"] };
  const models = ["opus", "sonnet"].map((family) => ({
    slug: `claude-${family}-5-5`,
    name: `Claude ${family}`,
    isCustom: false,
    capabilities: { optionDescriptors: [descriptor] },
  }));
  const onProviderModelSelect = vi.fn();
  const props = {
    provider: ProviderDriverKind.make("claudeAgent"),
    model: "claude-opus-5-5",
    models,
    onProviderModelSelect,
  };
  await render({ ...props, prompt: "Ultrathink:\nExplain" });
  expect(selectedLabel()).toBeUndefined();
  await act(() => familyButton("Claude opus, Medium reasoning").click());
  expect(onPromptChange).toHaveBeenLastCalledWith("Explain");
  expect(currentOptions()).toContainEqual({ id: "effort", value: "medium" });
  await act(() => familyButton("Claude sonnet, Extra High reasoning").click());
  expect(onProviderModelSelect).toHaveBeenCalledExactlyOnceWith(instanceId, "claude-sonnet-5-5", {
    effort: { id: "effort", value: "xhigh" },
  });
  expect(onPromptChange).toHaveBeenLastCalledWith("Explain");
  await render({ ...props, prompt: "Ultrathink:\nPlease ultrathink further" });
  expect(buttons().every((button) => button.disabled)).toBe(true);
  await act(() => familyButton("Claude sonnet, High reasoning").click());
  expect(onProviderModelSelect).toHaveBeenCalledTimes(1);
});

const wrappingEffort = {
  ...effort,
  options: [
    ...effort.options,
    { id: "adaptive", label: "Adaptive model supplied effort with an unusuallylongunbrokenlabel" },
  ],
};
const genericModels = [
  {
    slug: "test-model",
    name: "Test",
    isCustom: false,
    capabilities: { optionDescriptors: [wrappingEffort, fast] },
  },
];

function ShortcutRailsFixture({
  width,
  height,
  codex,
  hero,
  initialPrompt = "",
  onAccountSelect,
  onProviderModelSelect,
}: {
  width: number;
  height: number;
  codex: boolean;
  hero: boolean;
  initialPrompt?: string;
  onAccountSelect: ComponentProps<typeof ProviderInstanceShortcuts>["onSelect"];
  onProviderModelSelect: NonNullable<
    ComponentProps<typeof ReasoningEffortShortcuts>["onProviderModelSelect"]
  >;
}) {
  const [workspace, setWorkspace] = useState<HTMLDivElement | null>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const bandRef = useRef<HTMLDivElement>(null);
  const accountGroupRef = useRef<HTMLDivElement>(null);
  const effortGroupRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  const [prompt, setPrompt] = useState({ value: initialPrompt, cursor: initialPrompt.length });
  const rails = useComposerShortcutRails({
    host,
    workspace,
    formRef,
    bandRef,
    accountGroupRef,
    effortGroupRef,
    eligible: true,
    contentKey: codex,
  });
  const provider = ProviderDriverKind.make(codex ? "codex" : "opencode");
  const models = codex ? familyModels : genericModels;
  const model = models[0]!.slug;
  const entries = deriveProviderInstanceEntries(
    Array.from(
      { length: 9 },
      (_, index) =>
        ({
          instanceId: index === 0 ? instanceId : ProviderInstanceId.make(`account-${index + 1}`),
          driver: provider,
          displayName: `Account ${index + 1}`,
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-11-16T00:00:00.000Z",
          models,
          slashCommands: [],
          skills: [],
        }) satisfies ServerProvider,
    ),
  );
  const shortcuts = (
    <ComposerShortcutRails
      bandRef={bandRef}
      {...rails}
      accounts={
        <ProviderInstanceShortcuts
          instanceEntries={entries}
          settings={DEFAULT_UNIFIED_SETTINGS}
          activeInstanceId={instanceId}
          model={model}
          lockedProvider={null}
          lockedContinuationGroupKey={null}
          disabled={false}
          visible={rails.visible}
          groupRef={accountGroupRef}
          getModelDisabledReason={() => null}
          onSelect={onAccountSelect}
        />
      }
      effort={
        <ReasoningEffortShortcuts
          provider={provider}
          instanceId={instanceId}
          draftId={draftId}
          model={model}
          models={models}
          visible={rails.visible}
          groupRef={effortGroupRef}
          onProviderModelSelect={onProviderModelSelect}
        />
      }
    />
  );
  return (
    <div
      ref={setWorkspace}
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        width,
        height,
        display: "flex",
        flexDirection: "column",
      }}
    >
      <header
        data-chat-header
        className="flex h-(--workspace-topbar-height) shrink-0 items-center px-3"
      >
        synthetic-project / New thread
      </header>
      <div data-fixture-canvas className="relative min-h-0 flex-1">
        <ComposerLayout hero={hero}>
          <ComposerLayoutLane>
            <div
              data-chat-composer-stack="true"
              className="pointer-events-auto relative mx-auto w-full max-w-(--chat-content-max-width)"
            >
              {hero ? (
                <ComposerLayoutHeadline>
                  <div className="pb-4">
                    <DraftHeroProjectHeading projectName="synthetic-project">
                      <button type="button">synthetic-project</button>
                    </DraftHeroProjectHeading>
                    <p className="mt-2 text-center text-sm">or start without a project</p>
                  </div>
                </ComposerLayoutHeadline>
              ) : null}
              <ComposerSurface.Shell contextRow>
                <ComposerSurface.Host>
                  <form
                    ref={formRef}
                    data-chat-composer-form="true"
                    onSubmit={(event) => event.preventDefault()}
                  >
                    {host ? createPortal(shortcuts, host) : null}
                    <div
                      data-chat-composer-main-surface="true"
                      className={composerMainSurfaceClassName()}
                    >
                      <ComposerLayoutBody>
                        <ComposerPromptEditorTiptap
                          editorRef={editorRef}
                          value={prompt.value}
                          cursor={prompt.cursor}
                          richTextEnabled={false}
                          contextRecords={new Map()}
                          skills={[]}
                          disabled={false}
                          ariaLabel="Message"
                          placeholder="Ask anything. @ files, $ skills, / commands"
                          className={composerLayoutPromptClassName}
                          placeholderClassName={composerLayoutPlaceholderClassName}
                          onChange={(value, cursor) => setPrompt({ value, cursor })}
                          onPaste={() => {}}
                        />
                      </ComposerLayoutBody>
                      <ComposerLayoutActions className="justify-end gap-2">
                        <ComposerControl aria-label="Model picker">Sol Medium</ComposerControl>
                        <ComposerPrimaryActions
                          compact
                          canOperateThread
                          pendingAction={null}
                          isRunning={false}
                          canInterrupt={false}
                          isSendBusy={false}
                          sendDisabledReason={null}
                          isEnvironmentUnavailable={false}
                          isPreparingWorktree={false}
                          hasSendableContent={prompt.value.length > 0}
                          onPreviousPendingQuestion={() => {}}
                          onInterrupt={() => {}}
                        />
                      </ComposerLayoutActions>
                    </div>
                  </form>
                </ComposerSurface.Host>
                <ComposerSurface.ContextStrip />
              </ComposerSurface.Shell>
              {hero ? <div data-composer-layout-hero-spacer className="h-4 sm:h-5" /> : null}
            </div>
          </ComposerLayoutLane>
          <ComposerLayoutFooter>
            <div ref={setHost} data-chat-composer-shortcut-host="true" />
            <div aria-hidden className="pb-safe">
              <div data-composer-layout-bottom-space className="h-4 sm:h-5" />
            </div>
          </ComposerLayoutFooter>
        </ComposerLayout>
      </div>
    </div>
  );
}

function expectContained(inner: DOMRect, outer: DOMRect) {
  // Browser layout rounds scroll dimensions to whole pixels but retains fractional text bounds.
  expect(inner.left).toBeGreaterThanOrEqual(outer.left - 1);
  expect(inner.right).toBeLessThanOrEqual(outer.right + 1);
  expect(inner.top).toBeGreaterThanOrEqual(outer.top - 1);
  expect(inner.bottom).toBeLessThanOrEqual(outer.bottom + 1);
}

function expectProductionComposerLayout() {
  const canvas = container.querySelector<HTMLElement>("[data-fixture-canvas]")!;
  const header = container.querySelector<HTMLElement>("[data-chat-header]")!;
  const form = container.querySelector<HTMLElement>("[data-chat-composer-form]")!;
  const editor = container.querySelector<HTMLElement>('[role="textbox"]')!;
  const band = container.querySelector<HTMLElement>("[data-chat-composer-shortcut-rails]")!;
  const headline = container.querySelector<HTMLElement>("[data-composer-layout-headline]");
  const bounds = canvas.getBoundingClientRect();
  expect(bounds.top).toBeGreaterThanOrEqual(header.getBoundingClientRect().bottom);
  expectContained(form.getBoundingClientRect(), bounds);
  expectContained(editor.getBoundingClientRect(), form.getBoundingClientRect());
  expectContained(band.getBoundingClientRect(), bounds);
  expect(form.getBoundingClientRect().bottom).toBeLessThanOrEqual(band.getBoundingClientRect().top);
  if (headline && headline.getBoundingClientRect().height > 0) {
    expectContained(headline.getBoundingClientRect(), bounds);
    expect(headline.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      form.getBoundingClientRect().top,
    );
  }
  for (const label of band.querySelectorAll<HTMLElement>(
    '[data-composer-shortcut-group="effort"] > [role="group"] > span',
  )) {
    const text = document.createRange();
    text.selectNodeContents(label);
    for (const rect of text.getClientRects()) {
      expectContained(rect, label.getBoundingClientRect());
      expectContained(rect, band.getBoundingClientRect());
    }
  }
  for (const element of [canvas, band, ...band.querySelectorAll<HTMLElement>("button"), editor]) {
    const rect = element.getBoundingClientRect();
    if (element === canvas || element === band) {
      expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
      expect(element.scrollHeight).toBeLessThanOrEqual(element.clientHeight + 1);
      continue;
    }
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    expect(hit === element || element.contains(hit)).toBe(true);
  }
  const documentScroller = document.scrollingElement!;
  expect(documentScroller.scrollWidth).toBeLessThanOrEqual(documentScroller.clientWidth + 1);
  expect(documentScroller.scrollHeight).toBeLessThanOrEqual(documentScroller.clientHeight + 1);
}

// A 320px window leaves a 296px chat canvas after the production side gutters.
// Group by height first so the viewport switches height only once across the 40-case matrix.
const composerLayoutCases = [240, 800].flatMap((height) =>
  [296, 320, 380, 620, 900].flatMap((width) =>
    [true, false].flatMap((hero) => [true, false].map((codex) => ({ width, height, hero, codex }))),
  ),
);

it.each(composerLayoutCases)(
  "reserves editor and rails below the header at $width×$height (hero=$hero, codex=$codex)",
  async ({ width, height, hero, codex }) => {
    await using _fixture = await setupTest(true);
    await ensureViewport(width, height);
    await (fontsReadyPromise ??= document.fonts.ready);
    const onAccountSelect = vi.fn();
    const onProviderModelSelect = vi.fn();
    // Interaction runs once per hero and codex shape: hero at the narrowest canvas, the
    // conversation layout at the widest. Every cell still hit-tests every button.
    const interacts = height === 240 && width === (hero ? 296 : 900);
    await act(
      async () =>
        await root.rerender(
          <ShortcutRailsFixture
            key={`${width}-${height}-${codex}-${hero}`}
            hero={hero}
            width={width}
            height={height}
            codex={codex}
            onAccountSelect={onAccountSelect}
            onProviderModelSelect={onProviderModelSelect}
          />,
        ),
    );
    const band = container.querySelector<HTMLElement>("[data-chat-composer-shortcut-rails]")!;
    const content = container.querySelector<HTMLElement>("[data-chat-composer-shortcut-content]")!;
    const host = band.closest<HTMLElement>("[data-chat-composer-shortcut-host]")!;
    await expect
      .poll(
        () => {
          const bandRect = band.getBoundingClientRect();
          const contentRect = content.getBoundingClientRect();
          return (
            bandRect.height > 0 &&
            bandRect.height === contentRect.height &&
            bandRect.width === host.clientWidth
          );
        },
        { interval: 10 },
      )
      .toBe(true);
    const bounds = band.getBoundingClientRect();
    expect(bounds.width).toBe(host.clientWidth);
    expectProductionComposerLayout();
    expect(getComputedStyle(band).overflowX).toBe("visible");
    expect(getComputedStyle(band).overflowY).toBe("visible");
    const elements = [
      band,
      ...band.querySelectorAll<HTMLElement>(
        "[data-chat-composer-shortcut-content], [data-composer-shortcut-group], [data-composer-shortcut-plate], button",
      ),
    ];
    for (const element of elements) {
      const context = JSON.stringify({
        width,
        height,
        codex,
        element: element.tagName,
        label: element.getAttribute("aria-label"),
        className: element.className,
      });
      expect(element.getBoundingClientRect().height).toBeGreaterThan(0);
      expectContained(element.getBoundingClientRect(), bounds);
      expect(element.scrollWidth, context).toBeLessThanOrEqual(element.clientWidth + 1);
      expect(element.scrollHeight, context).toBeLessThanOrEqual(element.clientHeight + 1);
    }
    const accounts = band.querySelectorAll<HTMLButtonElement>(
      '[aria-label="Provider accounts"] button',
    );
    const efforts = band.querySelectorAll<HTMLButtonElement>(
      '[data-composer-shortcut-group="effort"] button',
    );
    expect(accounts).toHaveLength(9);
    expect(efforts).toHaveLength(codex ? 6 : 4);
    for (const button of efforts) {
      const text = document.createRange();
      text.selectNodeContents(button);
      for (const rect of text.getClientRects()) {
        expectContained(rect, button.getBoundingClientRect());
      }
    }
    // Every viewport checks that each button is enabled, focusable and hit-tested at its
    // center, which is where a click lands. Clicking, Tab order, Enter and typing do not
    // depend on the viewport, so they run in one short cell for each shape.
    const pointerClickTargets = new Set<HTMLButtonElement>([
      accounts[0]!,
      accounts[accounts.length - 1]!,
      efforts[0]!,
      efforts[efforts.length - 1]!,
    ]);
    for (const button of [...accounts, ...efforts]) {
      expect(button.disabled).toBe(false);
      expect(button.tabIndex).toBe(0);
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      expect(hit === button || button.contains(hit)).toBe(true);
      if (interacts) {
        if (pointerClickTargets.has(button)) await userEvent.click(button);
        else await act(() => button.click());
      }
    }
    if (interacts) {
      expect(onAccountSelect).toHaveBeenCalledTimes(accounts.length);
      expect(onAccountSelect).toHaveBeenLastCalledWith(
        ProviderInstanceId.make("account-9"),
        codex ? "gpt-6.2-sol" : "test-model",
      );
      if (codex) {
        expect(onProviderModelSelect).toHaveBeenLastCalledWith(instanceId, "gpt-6.3-astra", {
          effort: { id: "reasoningEffort", value: "xhigh" },
        });
      } else {
        expect(currentOptions()).toContainEqual({ id: "reasoningEffort", value: "adaptive" });
      }
    }
    for (const button of accounts) {
      expect(button.clientHeight).toBeGreaterThanOrEqual(26);
      expectContained(
        button.querySelector("[data-provider-shortcut-label]")!.getBoundingClientRect(),
        button.getBoundingClientRect(),
      );
    }
    if (!interacts) return;
    const visited = new Set<Element>();
    accounts[0]!.focus();
    for (let index = 0; index < accounts.length + efforts.length; index++) {
      if (document.activeElement) visited.add(document.activeElement);
      await userEvent.keyboard("{Tab}");
    }
    expect([...accounts, ...efforts].every((button) => visited.has(button))).toBe(true);
    const high = Array.from(efforts).find((button) => button.textContent === "High")!;
    high.focus();
    expect(document.activeElement).toBe(high);
    await userEvent.keyboard("{Enter}");
    expect(currentOptions()).toContainEqual({ id: "reasoningEffort", value: "high" });
    const editor = container.querySelector<HTMLElement>('[role="textbox"]')!;
    await userEvent.click(editor);
    expect(editor.textContent).toBe("");
    await page.elementLocator(editor).fill("repair");
    expect(editor.textContent).toContain("repair");
    expectProductionComposerLayout();
  },
);

it.each([false, true])(
  "keeps a growing focused draft and every shortcut operable in a narrow pane of a wide window (hero=%s)",
  async (hero) => {
    await using _fixture = await setupTest(true);
    await ensureViewport(900, 240);
    const view = (width: number, height: number) => (
      <ShortcutRailsFixture
        width={width}
        height={height}
        codex
        hero={hero}
        initialPrompt={Array.from({ length: 12 }, (_, index) => `Draft line ${index + 1}`).join(
          "\n",
        )}
        onAccountSelect={vi.fn()}
        onProviderModelSelect={vi.fn()}
      />
    );
    await act(async () => await root.rerender(view(320, 240)));
    const band = container.querySelector<HTMLElement>("[data-chat-composer-shortcut-rails]")!;
    await expect
      .poll(() => band.getBoundingClientRect().height, { interval: 10 })
      .toBeGreaterThan(0);
    expectProductionComposerLayout();
    const editor = container.querySelector<HTMLElement>('[role="textbox"]')!;
    expect(editor.scrollHeight).toBeGreaterThan(editor.clientHeight);
    await userEvent.click(editor);
    await userEvent.keyboard("continued");
    expect(editor.textContent).toContain("continued");
    expectProductionComposerLayout();
    const shortHeight = band.getBoundingClientRect().height;
    await ensureViewport(900, 800);
    await act(async () => await root.rerender(view(620, 800)));
    await expect
      .poll(
        () => container.querySelector<HTMLElement>("[data-chat-composer-overlay]")!.dataset.short,
        { interval: 10 },
      )
      .toBe("false");
    await expect
      .poll(() => band.getBoundingClientRect().height, { interval: 10 })
      .toBe(
        container
          .querySelector<HTMLElement>("[data-chat-composer-shortcut-content]")!
          .getBoundingClientRect().height,
      );
    expectProductionComposerLayout();
    await ensureViewport(900, 240);
    await act(async () => await root.rerender(view(320, 240)));
    await expect
      .poll(() => band.getBoundingClientRect().height, { interval: 10 })
      .toBe(shortHeight);
    expect(editor.textContent).toContain("continued");
    expectProductionComposerLayout();
  },
);
