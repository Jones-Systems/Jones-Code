import type { DestructiveBatchView } from "@t3tools/client-runtime/jones/attention-notifications";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
// The layout tests measure real geometry, so the app's styles must apply.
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

it("names the origin once when the server's label already says how it was asked", async () => {
  const pill = (screen: { container: HTMLElement }) =>
    screen.container.querySelector('[data-slot="destructive-origin"]')?.textContent ?? null;
  await using typed = await render(
    card({ batch: { ...batch, origin: { kind: "manual", device: "Manual" } } }),
  );
  expect(pill(typed)).toBe("Manual");
  await using scheduled = await render(
    card({ batch: { ...batch, origin: { kind: "other", device: "Scheduled" } } }),
  );
  expect(pill(scheduled)).toBe("Scheduled");
  await using unnamed = await render(
    card({ batch: { ...batch, origin: { kind: "other", device: "" } } }),
  );
  expect(pill(unnamed)).toBeNull();
});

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
  await expect.element(screen.getByRole("button", { name: "Approve 4 of 4" })).toBeVisible();
  const note = screen.getByRole("textbox", { name: "Note to the agent" });
  await expect.element(note).toHaveValue("");
});

it("approves a subset: unchecking an item updates the count, size and button", async () => {
  const onApprove = vi.fn();
  await using screen = await render(card({ onApprove }));
  await screen.getByRole("checkbox", { name: "Old build caches" }).click();

  const summary = screen.container.querySelector('[data-slot="destructive-summary"]')!;
  expect(summary.textContent).toMatch(/3 selected \(~620 MB\+ to remove\) · 1 skipped/);
  await screen.getByRole("button", { name: "Approve 3 of 4" }).click();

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

  await screen.getByRole("button", { name: "Approve 4 of 4" }).click();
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

it("shows an item's explanation and bullets when expanded, and hides them again", async () => {
  await using screen = await render(card());
  const row = () =>
    screen.container.querySelectorAll<HTMLElement>('[data-slot="destructive-item"]')[2]!;
  const toggle = screen.getByRole("button", {
    name: "Show details for node_modules in archived projects",
  });
  await expect.element(toggle).toHaveTextContent("Details");
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect.element(screen.getByText("Only projects archived for over a year.")).toBeVisible();
  await expect.element(screen.getByText("scratch-app")).toBeVisible();
  const hide = screen.getByRole("button", {
    name: "Hide details for node_modules in archived projects",
  });
  await expect.element(hide).toHaveAttribute("aria-expanded", "true");
  const details = row().querySelector<HTMLElement>('[data-slot="destructive-item-details"]')!;
  expect(hide.element().getAttribute("aria-controls")).toBe(details.id);

  await hide.click();
  expect(row().querySelector('[data-slot="destructive-item-details"]')).toBeNull();
  expect(screen.container.textContent).not.toContain("Only projects archived for over a year.");
});

it("marks a skipped item as skipped, and clears the mark when it is ticked again", async () => {
  await using screen = await render(card());
  const row = () =>
    screen.container.querySelectorAll<HTMLElement>('[data-slot="destructive-item"]')[0]!;
  expect(row().dataset.state).toBe("checked");
  expect(row().querySelector('[data-slot="destructive-item-skipped"]')).toBeNull();

  await screen.getByRole("checkbox", { name: "Old build caches" }).click();
  expect(row().dataset.state).toBe("unchecked");
  expect(row().querySelector('[data-slot="destructive-item-skipped"]')?.textContent).toBe(
    "Skipped",
  );
  // A skipped title recedes to the muted colour; the size stays, for ticking it back.
  const title = row().querySelector<HTMLElement>('[data-slot="destructive-item-title"]')!;
  expect(title.className).toContain("text-muted-foreground");
  expect(row().querySelector('[data-slot="destructive-item-size"]')?.textContent).toBe("~1.20 GB");

  await screen.getByRole("checkbox", { name: "Old build caches" }).click();
  expect(row().dataset.state).toBe("checked");
  expect(row().querySelector('[data-slot="destructive-item-skipped"]')).toBeNull();
});

it("describes a member by its meta and marks it skipped when cleared", async () => {
  await using screen = await render(
    card({
      batch: {
        ...batch,
        items: [
          {
            id: "worktrees",
            label: "Closed thread worktrees",
            sizeBytes: null,
            members: [
              { id: "w1", label: "feat-a", meta: "merged · pushed", sizeBytes: 3 * MB },
              { id: "w2", label: "feat-b", sizeBytes: 1 * MB },
            ],
          },
        ],
      },
    }),
  );
  await screen.getByRole("button", { name: "Show details for Closed thread worktrees" }).click();
  const member = screen.getByRole("checkbox", { name: "feat-a" });
  await expect.element(member).toHaveAccessibleDescription("merged · pushed");
  await member.click();
  const rows = [
    ...screen.container.querySelectorAll<HTMLElement>('[data-slot="destructive-member"]'),
  ];
  expect(rows.map((row) => row.dataset.state)).toEqual(["unchecked", "checked"]);
  expect(
    screen.container.querySelector('[data-slot="destructive-item-live-size"]')?.textContent,
  ).toBe("Selected here: ~1.00 MB");
});

/** The request M Jones received: long titles, a sentence-long size summary, risk and members. */
const crowdedBatch: DestructiveBatchView = {
  id: "batch-crowded",
  shortTitle: "Clean Up Closed Thread Worktrees",
  origin: { kind: "manual", device: "Manual" },
  items: [
    {
      id: "clean",
      label: "Remove 1,045 clean checkouts of closed threads whose commits are already on GitHub",
      sizeBytes: null,
      sizeSummary: "1,045 checkouts across 4 machines (MacBook, Mac mini, VPS, Test Server)",
      description:
        "Second request (yesterday's expired unanswered): 1,045 checkouts across 4 machines have no uncommitted work and every commit is on GitHub. Each can be checked out again from its branch.",
      riskLabel: "Recoverable from GitHub",
      bullets: ["Only threads settled more than 7 days ago", "Primary project checkouts are kept"],
      members: [
        { id: "macbook", label: "MacBook", meta: "412 checkouts", sizeBytes: 12 * GB },
        { id: "mini", label: "Mac mini", meta: "389 checkouts", sizeBytes: 9 * GB },
      ],
    },
    {
      id: "unpushed",
      label: "Remove 3 closed-thread worktrees with unpushed local commits",
      sizeBytes: 240 * MB,
      description: "Their branches have commits that exist only on this machine.",
      riskLabel: "Unpushed",
    },
  ],
};

function geometry(element: Element) {
  return element.getBoundingClientRect();
}

it("gives a long title and description the row's full width beside a sentence-long size summary", async () => {
  const container = document.createElement("div");
  // The floating dock's narrower width, where the size column once crushed the text to a ribbon.
  container.style.width = "448px";
  document.body.append(container);
  await using screen = await render(card({ batch: crowdedBatch }), { container, router: false });

  const list = screen.container.querySelector<HTMLElement>('[data-slot="destructive-items"]')!;
  const row = list.querySelector<HTMLElement>('[data-slot="destructive-item"]')!;
  const label = screen.getByText(crowdedBatch.items[0]!.label).element();
  const description = row.querySelector('[data-slot="destructive-item-description"]')!;
  const size = row.querySelector('[data-slot="destructive-item-size"]')!;
  const risk = row.querySelector('[data-slot="destructive-item-risk"]')!;

  const listBox = geometry(list);
  // The text column spans the row: at least three quarters of the list, never a narrow ribbon.
  expect(geometry(description).width).toBeGreaterThan(listBox.width * 0.75);
  expect(geometry(label.parentElement!).width).toBeGreaterThan(listBox.width * 0.75);
  // The size and risk sit under the description as badges, inside the list, not beside the text.
  for (const badge of [size, risk]) {
    expect(geometry(badge).top).toBeGreaterThanOrEqual(geometry(description).bottom);
    expect(geometry(badge).right).toBeLessThanOrEqual(listBox.right);
  }
  expect(size.textContent).toBe(crowdedBatch.items[0]!.sizeSummary);
  // Nothing in the list overflows sideways.
  expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
});

it("keeps the summary, note and actions in view while a long checklist scrolls", async () => {
  const many: DestructiveBatchView = {
    ...crowdedBatch,
    items: Array.from({ length: 12 }, (_, index) => ({
      ...crowdedBatch.items[0]!,
      id: `item-${index}`,
      label: `${crowdedBatch.items[0]!.label} (${index + 1})`,
    })),
  };
  const original = { width: window.innerWidth, height: window.innerHeight };
  try {
    await page.viewport(1280, 900);
    await expect.poll(() => window.innerHeight).toBe(900);
    await using screen = await render(card({ batch: many }), { router: false });
    const list = screen.container.querySelector<HTMLElement>('[data-slot="destructive-items"]')!;
    const footer = screen.container.querySelector<HTMLElement>('[data-slot="destructive-footer"]')!;
    // 100dvh − 20rem = 580px, capped at 28rem.
    expect(getComputedStyle(list).maxHeight).toBe("448px");
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);

    await page.viewport(1280, 560);
    await expect.poll(() => window.innerHeight).toBe(560);
    // A shorter window gives the list less, so the card keeps its footer on screen.
    await expect.poll(() => getComputedStyle(list).maxHeight).toBe("240px");
    expect(geometry(footer).bottom).toBeLessThanOrEqual(window.innerHeight);
    await expect.element(screen.getByRole("button", { name: "Approve 12 of 12" })).toBeVisible();
  } finally {
    await page.viewport(original.width, original.height);
  }
});

it("fills a height-bound window: the checklist gives way and the footer stays inside it", async () => {
  const container = document.createElement("div");
  container.style.cssText = "width: 420px; height: 420px; display: flex; flex-direction: column;";
  document.body.append(container);
  const many: DestructiveBatchView = {
    ...crowdedBatch,
    items: Array.from({ length: 8 }, (_, index) => ({
      ...crowdedBatch.items[1]!,
      id: `item-${index}`,
    })),
  };
  await using screen = await render(card({ batch: many, fill: true }), {
    container,
    router: false,
  });
  const root = screen.container.querySelector<HTMLElement>('[data-slot="destructive-hold-card"]')!;
  const list = root.querySelector<HTMLElement>('[data-slot="destructive-items"]')!;
  const footer = root.querySelector<HTMLElement>('[data-slot="destructive-footer"]')!;
  expect(geometry(root).bottom).toBeLessThanOrEqual(geometry(container).bottom + 0.5);
  expect(geometry(footer).bottom).toBeLessThanOrEqual(geometry(container).bottom + 0.5);
  expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
});

it("adds & Send to the approve button once a note is typed, and hands the note back", async () => {
  const onApprove = vi.fn();
  await using screen = await render(card({ onApprove }));
  await userEvent.type(screen.getByRole("textbox", { name: "Note to the agent" }), "keep the logs");

  await screen.getByRole("button", { name: "Approve 4 of 4 & Send" }).click();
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
  await expect.element(screen.getByRole("button", { name: "Approve 0 of 1" })).toBeDisabled();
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
  await expect.element(screen.getByRole("button", { name: "Approve 4 of 4" })).toBeDisabled();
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
