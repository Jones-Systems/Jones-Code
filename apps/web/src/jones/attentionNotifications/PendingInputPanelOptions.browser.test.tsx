import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { ComposerPendingUserInputPanel } from "../../components/chat/ComposerPendingUserInputPanel";
import type { PendingUserInput } from "../../session-logic";
import { render } from "../../../test/render";
import "~/index.css";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const prompt: PendingUserInput = {
  requestId: RuntimeRequestId.make("question-options"),
  createdAt: "2026-12-01T00:00:00.000Z",
  dismissible: false,
  responseCapability: "live",
  questions: [
    {
      id: "question",
      header: "Rollout",
      question: "How should this ship?",
      options: [
        {
          label: "Incremental",
          description: "One module at a time",
          preview: "Ship the **parser** first, then the writer.",
        },
        { label: "All at once", description: "A single release" },
        {
          label: "Behind a flag",
          description: "Dark launch",
          preview: "Enable for staff before everyone.",
        },
      ],
      multiSelect: false,
    },
  ],
};

function panel(props: Partial<Parameters<typeof ComposerPendingUserInputPanel>[0]> = {}) {
  return (
    <ComposerPendingUserInputPanel
      pendingUserInputs={[prompt]}
      cwd={undefined}
      threadRef={threadRef}
      respondingRequestIds={[]}
      answers={{}}
      questionIndex={0}
      onToggleOption={vi.fn(() => true)}
      onAdvance={vi.fn()}
      onDismiss={vi.fn()}
      {...props}
    />
  );
}

const toggles = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLElement>("[data-option-preview-toggle]"),
];

it("collapses its own card by default, as the thread composer's does", async () => {
  await using screen = await render(panel());
  await expect.element(screen.getByText("How should this ship?")).toBeVisible();
  const trigger = screen.container.querySelector<HTMLElement>("[data-pending-user-input-toggle]")!;
  trigger.click();
  await expect.poll(() => trigger.dataset.pendingUserInputToggle).toBe("collapsed");
  // The options fold away; the header keeps a one-line summary of the question.
  await expect.poll(() => screen.container.textContent).not.toContain("Incremental");
});

it("keeps the question open and drops its collapse control when the host minimizes the card", async () => {
  await using screen = await render(panel({ collapsible: false }));
  const trigger = screen.container.querySelector<HTMLButtonElement>(
    "[data-pending-user-input-toggle]",
  )!;
  expect(trigger.disabled).toBe(true);
  // No chevron icon is drawn inside the header trigger.
  expect(trigger.querySelector("svg")).toBeNull();

  trigger.click();
  await expect.element(screen.getByText("How should this ship?")).toBeVisible();
});

it("takes the 1–9 shortcuts by default and leaves them alone when told to", async () => {
  const onToggleOption = vi.fn(() => true);
  await using enabled = await render(panel({ onToggleOption }));
  await expect.element(enabled.getByText("Incremental")).toBeVisible();
  await userEvent.keyboard("2");
  expect(onToggleOption).toHaveBeenCalledWith("question", "All at once");
  await enabled.unmount();

  const other = vi.fn(() => true);
  await using disabled = await render(panel({ onToggleOption: other, shortcutsEnabled: false }));
  await expect.element(disabled.getByText("Incremental")).toBeVisible();
  await userEvent.keyboard("2");
  expect(other).not.toHaveBeenCalled();
});

it("still selects an option by clicking when the shortcuts are left to another panel", async () => {
  const onToggleOption = vi.fn(() => true);
  await using screen = await render(panel({ onToggleOption, shortcutsEnabled: false }));
  await screen.getByRole("button", { name: /All at once/ }).click();
  expect(onToggleOption).toHaveBeenCalledWith("question", "All at once");
});

it("shows every option preview in the open by default", async () => {
  await using screen = await render(panel());
  await expect.element(screen.getByText(/Ship the/)).toBeVisible();
  await expect.element(screen.getByText("Enable for staff before everyone.")).toBeVisible();
  expect(toggles(screen.container)).toHaveLength(0);
});

it("folds each preview behind a chevron when asked, only where there is a preview", async () => {
  await using screen = await render(panel({ expandableOptionPreviews: true }));
  expect(screen.container.textContent).not.toContain("Enable for staff before everyone.");
  expect(screen.container.textContent).not.toContain("Ship the");
  // Two of the three options have a preview.
  expect(toggles(screen.container)).toHaveLength(2);
});

it("unfolds one preview inline and folds it again, independently of the others", async () => {
  await using screen = await render(panel({ expandableOptionPreviews: true }));
  const [first, second] = toggles(screen.container);
  expect(first?.getAttribute("aria-expanded")).toBe("false");

  first!.click();
  await expect.element(screen.getByText(/Ship the/)).toBeVisible();
  expect(first?.getAttribute("aria-expanded")).toBe("true");
  expect(first?.getAttribute("aria-label")).toBe("Hide option details");
  expect(screen.container.textContent).not.toContain("Enable for staff before everyone.");
  expect(second?.getAttribute("aria-expanded")).toBe("false");

  first!.click();
  await expect.poll(() => screen.container.textContent).not.toContain("Ship the");
});

it("unfolding a preview does not select the option", async () => {
  const onToggleOption = vi.fn(() => true);
  await using screen = await render(panel({ expandableOptionPreviews: true, onToggleOption }));
  toggles(screen.container)[0]!.click();
  await expect.element(screen.getByText(/Ship the/)).toBeVisible();
  expect(onToggleOption).not.toHaveBeenCalled();
});

it("draws the chevron directly under the option's shortcut key", async () => {
  await using screen = await render(panel({ expandableOptionPreviews: true }));
  const chevron = toggles(screen.container)[0]!;
  const row = chevron.parentElement!;
  const key = row.querySelector("kbd")!;
  const keyBox = key.getBoundingClientRect();
  const chevronBox = chevron.getBoundingClientRect();
  expect(chevronBox.top).toBeGreaterThanOrEqual(keyBox.bottom - 1);
  const keyCentre = keyBox.left + keyBox.width / 2;
  const chevronCentre = chevronBox.left + chevronBox.width / 2;
  expect(Math.abs(keyCentre - chevronCentre)).toBeLessThan(8);
});

it("places extra header controls in the header row", async () => {
  await using screen = await render(
    panel({
      headerActions: (
        <button type="button" aria-label="Pop out">
          Pop
        </button>
      ),
    }),
  );
  await expect.element(screen.getByRole("button", { name: "Pop out" })).toBeVisible();
});
