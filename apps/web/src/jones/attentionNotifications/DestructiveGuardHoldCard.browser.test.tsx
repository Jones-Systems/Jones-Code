import type { DestructiveBatchView } from "@t3tools/client-runtime/jones/attention-notifications";
import { expect, it, vi } from "vite-plus/test";
import "~/index.css";
import { page, userEvent } from "vite-plus/test/browser";
// The layout test measures real geometry, so the app's styles must apply.
import "~/index.css";

import { render } from "../../../test/render";
import { DestructiveGuardHoldCard } from "./DestructiveGuardHoldCard";

const MB = 1024 * 1024;
const GB = 1024 * MB;

const batch: DestructiveBatchView = {
  id: "batch-1",
  shortTitle: "Clean up disk",
  origin: {
    kind: "voice",
    device: "MacBook",
    transcriptExcerpt: "delete the old build caches and simulators",
  },
  items: [
    { id: "caches", label: "Old build caches", sizeBytes: Math.round(1.2 * GB) },
    {
      id: "sims",
      label: "Unused simulators",
      sizeBytes: 600 * MB,
      members: [
        { id: "ios16", label: "iOS 16.4", sizeBytes: 300 * MB },
        { id: "ios17", label: "iOS 17.0", sizeBytes: 200 * MB },
        { id: "ios17-2", label: "iOS 17.2", sizeBytes: 100 * MB },
      ],
    },
    {
      id: "modules",
      label: "node_modules in archived projects",
      sizeBytes: null,
      expandedExplanation: "Only projects archived for over a year.",
      bullets: ["old-site", "scratch-app"],
    },
    { id: "logs", label: "Stale logs", sizeBytes: 20 * MB },
  ],
};

function card(overrides: Partial<Parameters<typeof DestructiveGuardHoldCard>[0]> = {}) {
  return (
    <DestructiveGuardHoldCard
      batch={batch}
      onApprove={vi.fn()}
      onDenyAll={vi.fn()}
      {...overrides}
    />
  );
}

it("identifies the voice request without a speaker verdict and hides its transcript until opened", async () => {
  await using screen = await render(card());
  expect(screen.container.textContent).not.toContain("delete the old build caches");
  await expect.element(screen.getByText("DESTRUCTIVE")).toBeVisible();
  await expect.element(screen.getByText("Voice · MacBook")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Speaker unverified");

  await screen.getByRole("button", { name: "Transcript snippet" }).click();
  await expect.element(screen.getByText(/delete the old build caches/)).toBeVisible();
});

it("offers no transcript for a request that was not spoken", async () => {
  await using screen = await render(
    card({ batch: { ...batch, origin: { kind: "manual", device: "MacBook" } } }),
  );
  await expect.element(screen.getByText("Manual · MacBook")).toBeVisible();
  expect(screen.container.querySelector('[data-slot="destructive-transcript-toggle"]')).toBeNull();
});

it.each([360, 448])(
  "keeps the text column wide beside a sentence-long size summary at %ipx",
  async (width) => {
    const container = document.createElement("div");
    container.style.width = `${width}px`;
    document.body.append(container);
    const sizeSummary = "1,045 checkouts across 4 machines (MacBook, Mac mini, VPS, Test Server)";
    const item = {
      id: "clean",
      label: "Remove 1,045 clean checkouts of closed threads",
      description: "Every commit is on GitHub, so each can be checked out again from its branch.",
      riskLabel: "Recoverable from GitHub",
      sizeBytes: null,
      sizeSummary,
      bullets: ["Primary project checkouts are kept"],
    };
    await using screen = await render(card({ batch: { ...batch, items: [item] } }), {
      container,
      router: false,
    });
    const list = screen.container.querySelector<HTMLElement>('[data-slot="destructive-items"]')!;
    const description = screen.getByText(item.description).element();
    expect(description.getBoundingClientRect().width).toBeGreaterThan(list.clientWidth * 0.6);
    await expect.element(screen.getByText(sizeSummary)).toBeVisible();
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
  },
);

it("numbers the items and shows sizes and detail controls only where available", async () => {
  await using screen = await render(card());
  const rows = [...screen.container.querySelectorAll('[data-slot="destructive-item"]')];
  expect(rows).toHaveLength(4);
  expect(
    rows.map((row) => row.querySelector('[data-slot="destructive-item-size"]')?.textContent),
  ).toEqual(["~1.20 GB", "~600 MB", undefined, "~20.0 MB"]);
  expect(screen.container.textContent).toContain("1.");
  expect(screen.container.textContent).toContain("4.");
  expect(
    rows.map((row) => row.querySelector('[data-slot="destructive-item-expand"]') !== null),
  ).toEqual([false, true, true, false]);
});

it("starts with everything approved and the note empty", async () => {
  await using screen = await render(card());
  const summary = screen.container.querySelector('[data-slot="destructive-summary"]')!;
  expect(summary.textContent).toMatch(/4 selected \(~1\.81 GB\+ to remove\) · 0 skipped/);
  await expect.element(screen.getByRole("button", { name: "Approve 4 selected" })).toBeVisible();
  const note = screen.getByRole("textbox", { name: "Note to the agent" });
  await expect.element(note).toHaveValue("");
});

it("approves a subset: unchecking an item updates the count, size and button", async () => {
  const onApprove = vi.fn();
  await using screen = await render(card({ onApprove }));
  await screen.getByRole("checkbox", { name: "Old build caches" }).click();

  const summary = screen.container.querySelector('[data-slot="destructive-summary"]')!;
  expect(summary.textContent).toMatch(/3 selected \(~620 MB\+ to remove\) · 1 skipped/);
  await screen.getByRole("button", { name: "Approve 3 selected" }).click();

  expect(onApprove).toHaveBeenCalledOnce();
  const [decision] = onApprove.mock.calls[0]!;
  expect(decision.approvedItemIds).toEqual(["sims", "modules", "logs"]);
  expect(decision.skippedItemIds).toEqual(["caches"]);
  expect(decision.note).toBeNull();
});

it("expands an item into its members and recalculates the total as members are cleared", async () => {
  const onApprove = vi.fn();
  await using screen = await render(card({ onApprove }));
  expect(screen.container.querySelector('[data-slot="destructive-members"]')).toBeNull();

  await screen.getByRole("button", { name: "Show details for Unused simulators" }).click();
  await expect.element(screen.getByRole("checkbox", { name: "iOS 17.0" })).toBeVisible();

  await screen.getByRole("checkbox", { name: "iOS 17.0" }).click();
  const summary = screen.container.querySelector('[data-slot="destructive-summary"]')!;
  // The group is still selected, now partly; 200 MB came off the total.
  expect(summary.textContent).toMatch(/4 selected \(~1\.61 GB\+ to remove\) · 0 skipped/);
  const group = screen.getByRole("checkbox", { name: "Unused simulators" }).element();
  expect(group.getAttribute("aria-checked")).toBe("mixed");

  await screen.getByRole("button", { name: "Approve 4 selected" }).click();
  const [decision] = onApprove.mock.calls[0]!;
  expect(decision.approvedMemberIds.sims).toEqual(["ios16", "ios17-2"]);
});

it("clearing every member skips the group", async () => {
  await using screen = await render(card());
  await screen.getByRole("button", { name: "Show details for Unused simulators" }).click();
  for (const name of ["iOS 16.4", "iOS 17.0", "iOS 17.2"]) {
    await screen.getByRole("checkbox", { name: name }).click();
  }
  const summary = screen.container.querySelector('[data-slot="destructive-summary"]')!;
  expect(summary.textContent).toMatch(/3 selected .* · 1 skipped/);
});

it("shows an item's explanation and bullets when expanded", async () => {
  await using screen = await render(card());
  await screen
    .getByRole("button", { name: "Show details for node_modules in archived projects" })
    .click();
  await expect.element(screen.getByText("Only projects archived for over a year.")).toBeVisible();
  await expect.element(screen.getByText("scratch-app")).toBeVisible();
});

it("keeps the selection count when a note is typed and hands the note back", async () => {
  const onApprove = vi.fn();
  await using screen = await render(card({ onApprove }));
  await userEvent.type(screen.getByRole("textbox", { name: "Note to the agent" }), "keep the logs");

  await screen.getByRole("button", { name: "Approve 4 selected" }).click();
  expect(onApprove.mock.calls[0]![0].note).toBe("keep the logs");
});

it("denies everything with the note, and approves nothing", async () => {
  const onApprove = vi.fn();
  const onDenyAll = vi.fn();
  await using screen = await render(card({ onApprove, onDenyAll }));
  await userEvent.type(screen.getByRole("textbox", { name: "Note to the agent" }), "not now");
  await screen.getByRole("button", { name: "Deny all" }).click();

  expect(onApprove).not.toHaveBeenCalled();
  expect(onDenyAll).toHaveBeenCalledWith("not now", []);
});

it("cannot approve when everything is skipped, but can still deny", async () => {
  await using screen = await render(
    card({ batch: { ...batch, items: [{ id: "only", label: "Only item", sizeBytes: 5 * MB }] } }),
  );
  await screen.getByRole("checkbox", { name: "Only item" }).click();
  await expect.element(screen.getByRole("button", { name: "Approve selected" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Deny all" })).toBeEnabled();
});

it("shows the paperclip only when attachments are supported", async () => {
  await using without = await render(card());
  expect(without.container.querySelector('input[type="file"]')).toBeNull();
  const onAttachFiles = vi.fn();
  await using withFiles = await render(card({ onAttachFiles }));
  expect(withFiles.container.querySelector('input[type="file"]')).not.toBeNull();
  await expect
    .element(withFiles.getByRole("button", { name: "Attach files to note" }))
    .toBeVisible();
});

it("disables every control while the request is being sent", async () => {
  await using screen = await render(card({ disabled: true }));
  await expect.element(screen.getByRole("button", { name: "Deny all" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Approve 4 selected" })).toBeDisabled();
  await expect.element(screen.getByRole("textbox", { name: "Note to the agent" })).toBeDisabled();
});

it("draws the quiet rose outline and tints only the header band", async () => {
  await using screen = await render(card({ header: <div data-testid="header">Header</div> }));
  const root = screen.container.querySelector<HTMLElement>('[data-slot="destructive-hold-card"]')!;
  expect(root.className).toContain("color-mix(in_srgb,var(--error)_30%,transparent)");
  // The surface tint is cleared so only the header carries colour.
  expect(root.className).toContain("--chat-composer-attached-tint:transparent");
  await expect.element(screen.getByTestId("header")).toBeVisible();
});

it.each([760, 400])(
  "keeps the checklist scrollable and the note and actions reachable at %ipx",
  async (height) => {
    await page.viewport(560, height);
    const items = Array.from({ length: 15 }, (_, i) => ({
      id: String(i),
      label: `Remove sample files from archive ${i + 1}`,
      description: "Keep the originals and only remove copies older than a month.",
      sizeBytes: MB,
    }));
    await using screen = await render(card({ batch: { ...batch, items } }));
    const field = screen.getByRole("textbox", { name: "Note to the agent" });
    const note = field.element() as HTMLTextAreaElement;
    const list = screen.container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const footer = screen.container.querySelector<HTMLElement>(
      '[data-slot="destructive-approve"]',
    )!;
    await field.fill("One line");
    const oneLine = note.clientHeight;
    await field.fill("Keep originals.\nCheck dates.\nSend a summary.");
    expect(note.clientHeight).toBeGreaterThan(oneLine);
    expect(note.scrollHeight).toBe(note.clientHeight);
    expect(note.getBoundingClientRect().top).toBeGreaterThan(list.getBoundingClientRect().bottom);
    if (height === 760) expect(list.clientHeight).toBeGreaterThan(256);
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    const last = screen.getByRole("checkbox", { name: "Remove sample files from archive 15" });
    await last.click();
    await expect.element(last).not.toBeChecked();
    expect(list.scrollTop).toBeGreaterThan(0);
    const transcript = "Keep the archive. ".repeat(180);
    await field.fill(transcript);
    expect(note.value).toBe(transcript);
    expect(note.scrollHeight).toBeGreaterThan(note.clientHeight);
    expect(footer.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
    expect(footer.getBoundingClientRect().top).toBeGreaterThan(note.getBoundingClientRect().bottom);
  },
);
