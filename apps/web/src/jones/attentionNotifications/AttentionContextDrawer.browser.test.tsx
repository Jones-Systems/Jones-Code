/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  rows: [] as Array<{ item: { id: string; type: string; requestId?: string } }>,
  text: new Map<string, string>(),
  textReads: [] as Array<string | undefined>,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadVisibleTurnItems: (() => state.rows) as never,
  useAssistantMessageText: ((_ref: unknown, itemId: string | undefined) => {
    state.textReads.push(itemId);
    return itemId === undefined ? null : (state.text.get(itemId) ?? null);
  }) as never,
}));
vi.mock(import("../../components/ChatMarkdown"), () => ({
  default: (({ text }: { text: string }) => <div data-testid="markdown">{text}</div>) as never,
}));

import { render } from "../../../test/render";
import { AttentionContextBody, AttentionContextToggle } from "./AttentionContextDrawer";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

/** The thread's items and message texts for one test; disposing it empties them again. */
function emptied(): Disposable {
  return {
    [Symbol.dispose]: () => {
      state.rows = [];
      state.text.clear();
      state.textReads.length = 0;
    },
  };
}

function seed(): Disposable {
  state.rows = [
    { item: { id: "m1", type: "assistant_message" } },
    { item: { id: "m2", type: "assistant_message" } },
    { item: { id: "q1", type: "user_input_request", requestId: "request-1" } },
    { item: { id: "m3", type: "assistant_message" } },
  ];
  state.text.set("m1", "An older message.");
  state.text.set("m2", "I can ship this two ways. Which do you prefer?");
  state.text.set("m3", "A later message.");
  return emptied();
}

/** The pill and its text as the card places them: apart, sharing one open state. */
function Drawer() {
  const [open, setOpen] = useState(false);
  const request = { threadRef, requestId: "request-1" };
  return (
    <>
      <AttentionContextToggle {...request} open={open} onOpenChange={setOpen} />
      {open ? <AttentionContextBody {...request} cwd={undefined} /> : null}
    </>
  );
}

it("defers reading the preceding message until the neutral Context pill is opened, then lets it close", async () => {
  using _seeded = seed();
  await using screen = await render(<Drawer />);
  const toggle = screen.getByRole("button", { name: "Context" });
  await expect.element(toggle).toBeVisible();
  expect(toggle.element().className).toContain("bg-secondary");
  expect(toggle.element().className).not.toMatch(/destructive|error|red/);
  expect(toggle.element().getAttribute("aria-expanded")).toBe("false");
  expect(screen.container.querySelector('[data-slot="attention-context-body"]')).toBeNull();
  expect(state.textReads).toEqual([]);

  await toggle.click();
  await expect
    .element(screen.getByTestId("markdown"))
    .toHaveTextContent("I can ship this two ways. Which do you prefer?");
  expect(screen.container.textContent).not.toContain("A later message.");
  expect(toggle.element().getAttribute("aria-expanded")).toBe("true");

  await toggle.click();
  expect(screen.container.querySelector('[data-slot="attention-context-body"]')).toBeNull();
});

it("scrolls inside a bounded drawer instead of growing the card", async () => {
  using _seeded = seed();
  state.text.set("m2", Array.from({ length: 80 }, (_, line) => `Line ${line}`).join("\n"));
  await using screen = await render(<Drawer />);
  await screen.getByRole("button", { name: "Context" }).click();
  const body = screen.container.querySelector<HTMLElement>('[data-slot="attention-context-body"]')!;
  expect(body.className).toContain("max-h-48");
  expect(body.className).toContain("overflow-y-auto");
});

it("says so when the message text is not available", async () => {
  using _seeded = seed();
  state.text.delete("m2");
  await using screen = await render(<Drawer />);
  await screen.getByRole("button", { name: "Context" }).click();
  await expect.element(screen.getByText("The earlier message is not available.")).toBeVisible();
});

it("is absent when the thread has no assistant message before the question", async () => {
  state.rows = [{ item: { id: "q1", type: "user_input_request", requestId: "request-1" } }];
  using _emptied = emptied();
  await using screen = await render(<Drawer />);
  expect(screen.container.querySelector('[data-slot="attention-context-toggle"]')).toBeNull();
});
