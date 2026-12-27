import "~/index.css";
import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { createModelCapabilities } from "@t3tools/shared/model";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { PortalContainerContext } from "../ui/portal-container";
import { ComposerEffortColumn, describeComposerEffort } from "./ComposerModelEffort";
import {
  readPromptUltrathink,
  type TraitsSelectionInput,
  useTraitsSelection,
} from "./TraitsPicker";
import { getComposerEffectiveTraitsOptions } from "./composerProviderState";

// Shaped like Devin over ACP: its session mode comes first, and its reasoning id is its own.
const models: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "fusion",
    name: "Fusion (Claude Opus 5.5 Medium + SWE-2 High)",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "mode",
          label: "Session Mode",
          type: "select",
          currentValue: "bypass",
          options: [
            { id: "code", label: "Code" },
            { id: "plan", label: "Plan" },
            { id: "bypass", label: "Bypass Permissions" },
          ],
        },
        {
          id: "thought_level",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          currentValue: "medium",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "speed",
          label: "Speed",
          type: "select",
          currentValue: "standard",
          options: [
            { id: "standard", label: "Standard" },
            { id: "fast", label: "Fast" },
          ],
        },
        { id: "auto_approve", label: "Auto-approve tools", type: "boolean", currentValue: false },
      ],
    }),
  },
];

function traitsInput(
  modelOptions: ReadonlyArray<ProviderOptionSelection>,
  onModelOptionsChange: (next: ReadonlyArray<ProviderOptionSelection> | undefined) => void,
): TraitsSelectionInput {
  return {
    provider: ProviderDriverKind.make("acpRegistry"),
    instanceId: ProviderInstanceId.make("devin"),
    models,
    model: "fusion",
    modelOptions,
    onModelOptionsChange,
  };
}

function Column() {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  const traits = traitsInput(options, (next) => setOptions(next ?? []));
  return (
    <>
      <div data-model-picker-effort>
        <ComposerEffortColumn traits={traits} />
      </div>
      <p role="status">{describeComposerEffort(traits, "bars", "sm").suffix}</p>
    </>
  );
}

it("draws an agent's reasoning as bars and keeps its mode out of the levels", async () => {
  await using screen = await render(<Column />, { router: false }); // no routes involved
  const status = screen.getByRole("status");
  expect(status.element().querySelector("[data-composer-effort-glyph]")).not.toBeNull();
  await expect.element(status).toHaveTextContent("");

  const levels = screen.getByRole("radiogroup", { name: "Thinking" });
  await expect.element(levels.getByRole("radio")).toHaveLength(3);
  await expect.element(screen.getByRole("radio", { name: "Plan" })).not.toBeInTheDocument();

  // Up and Down walk from the levels through the option rows without opening their menus.
  await userEvent.tab();
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
  const speed = screen.getByRole("button", { name: "Speed: Standard" });
  await expect.element(speed).toHaveFocus();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("menuitemradio", { name: "Standard" })).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await expect.element(speed).toHaveFocus();

  await userEvent.click(screen.getByText("Auto-approve tools"));
  await expect
    .element(screen.getByRole("switch", { name: "Auto-approve tools" }))
    .toHaveAttribute("aria-checked", "true");

  await userEvent.click(screen.getByRole("button", { name: "Session Mode: Bypass Permissions" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Plan" }));
  await expect
    .element(screen.getByRole("button", { name: "Session Mode: Plan" }))
    .toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
});

it("moves between effort and option rows with arrow keys in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <PortalContainerContext value={popoutWindow.document.body}>
          <Column />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
    { router: false },
  );

  const medium = popoutWindow.document.querySelector<HTMLButtonElement>(
    '[role="radio"][aria-checked="true"]',
  );
  if (medium === null) throw new Error("expected checked Medium radio");
  medium.focus();
  expect(popoutWindow.document.activeElement).toBe(medium);

  const press = (key: string) =>
    act(async () => {
      const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
      popoutWindow.document.activeElement?.dispatchEvent(
        new PopoutKeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    });

  await press("ArrowDown");
  expect(popoutWindow.document.activeElement?.textContent).toContain("High");

  await press("ArrowDown");
  expect(popoutWindow.document.activeElement?.textContent).toContain("Session Mode");

  await press("ArrowUp");
  expect(popoutWindow.document.activeElement?.textContent).toContain("High");
});

it("shows the inherited effort and saves explicit picks alongside other model options", async () => {
  const initialStore = useComposerDraftStore.getState();
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.setState(initialStore, true),
  };
  const draftId = DraftId.make("effort-column-draft");
  const instanceId = ProviderInstanceId.make("effort-column-codex");
  const provider = ProviderDriverKind.make("codex");
  const model = "gpt-6.2-sol";
  const choices = [
    { id: "low", label: "Quick" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "Deep", isDefault: true },
    { id: "xhigh", label: "Extra High" },
    { id: "max", label: "Maximum" },
    { id: "adaptive", label: "Adaptive model supplied effort" },
  ];
  const catalog = [
    {
      slug: model,
      name: "GPT-6.2 Sol",
      isCustom: false,
      capabilities: createModelCapabilities({
        optionDescriptors: [
          { id: "reasoningEffort", label: "Reasoning effort", type: "select", options: choices },
          { id: "fastMode", label: "Fast", type: "boolean" },
        ],
      }),
    },
  ];
  const otherOptions = [
    { id: "fastMode", value: true },
    { id: "futureTrait", value: "saved" },
  ];
  const input = { provider, instanceId, model, models: catalog, modelOptions: otherOptions };
  const inherited = getComposerEffectiveTraitsOptions({
    ...input,
    defaultModelSelection: {
      instanceId,
      model,
      options: [{ id: "reasoningEffort", value: "medium" }],
    },
    defaultDriverKind: provider,
  });
  await using screen = await render(
    <ComposerEffortColumn traits={{ ...input, ...inherited, draftId }} />,
    {
      router: false,
    },
  );
  const level = (label: string) => screen.getByRole("radio", { name: new RegExp(`^${label}`) });
  await expect.element(level("Medium")).toHaveAttribute("aria-checked", "true");
  expect(
    useComposerDraftStore.getState().stickyModelSelectionByProvider[instanceId],
  ).toBeUndefined();
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)).toBeNull();

  for (const { id, label } of choices) {
    await userEvent.click(level(label));
    const state = useComposerDraftStore.getState();
    const selection = state.stickyModelSelectionByProvider[instanceId];
    expect(selection).toEqual({
      instanceId,
      model,
      options: [{ id: "reasoningEffort", value: id }, ...otherOptions],
    });
    expect(state.getComposerDraft(draftId)?.modelSelectionByProvider[instanceId]).toEqual(
      selection,
    );
    await screen.rerender(
      <ComposerEffortColumn traits={{ ...input, draftId, modelOptions: selection?.options }} />,
    );
    await expect.element(level(label)).toHaveAttribute("aria-checked", "true");
  }
});

it("keeps prompt-injected reasoning under prompt control and respects the opt-out", async () => {
  const descriptor: Extract<ProviderOptionDescriptor, { type: "select" }> = {
    id: "effort",
    label: "Reasoning effort",
    type: "select",
    options: [
      { id: "high", label: "High", isDefault: true },
      { id: "ultrathink", label: "Ultrathink" },
    ],
    promptInjectedValues: ["ultrathink"],
  };
  const onModelOptionsChange = vi.fn();
  const onPromptEdit = vi.fn();
  const traits = {
    provider: ProviderDriverKind.make("claudeAgent"),
    instanceId: ProviderInstanceId.make("effort-column-claude"),
    model: "claude-opus-5-5",
    models: [
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus",
        isCustom: false,
        capabilities: createModelCapabilities({ optionDescriptors: [descriptor] }),
      },
    ],
    onModelOptionsChange,
    onPromptEdit,
  } satisfies TraitsSelectionInput;
  const view = (prompt: string) => (
    <ComposerEffortColumn traits={{ ...traits, promptUltrathink: readPromptUltrathink(prompt) }} />
  );
  await using screen = await render(view("Please ultrathink about this"), { router: false });
  const high = screen.getByRole("radio", { name: /^High/ });
  await expect.element(high).toBeDisabled();
  await expect.element(screen.getByRole("radio", { name: "Ultrathink" })).not.toBeInTheDocument();
  await act(() => (high.element() as HTMLButtonElement).click());
  expect(onPromptEdit).not.toHaveBeenCalled();
  expect(onModelOptionsChange).not.toHaveBeenCalled();

  await screen.rerender(view("Ultrathink:\nExplain"));
  await expect.element(high).toHaveAttribute("aria-checked", "false");
  await userEvent.click(high);
  expect(onPromptEdit).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
  expect(onPromptEdit.mock.calls[0]![0]("Ultrathink:\nExplain")).toBe("Explain");
  expect(onModelOptionsChange).toHaveBeenCalledExactlyOnceWith([{ id: "effort", value: "high" }]);

  onPromptEdit.mockClear();
  onModelOptionsChange.mockClear();
  function AttemptInjection() {
    const selection = useTraitsSelection({
      ...traits,
      promptUltrathink: readPromptUltrathink("Explain"),
      allowPromptInjectedEffort: false,
    });
    return (
      <button onClick={() => selection.changeSelect(descriptor, "ultrathink")}>
        Attempt injection
      </button>
    );
  }
  await screen.rerender(<AttemptInjection />);
  await userEvent.click(screen.getByRole("button", { name: "Attempt injection" }));
  expect(onPromptEdit).not.toHaveBeenCalled();
  expect(onModelOptionsChange).not.toHaveBeenCalled();
});
