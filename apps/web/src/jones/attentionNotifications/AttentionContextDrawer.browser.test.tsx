/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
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
import { AttentionContextDrawer } from "./AttentionContextDrawer";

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

function drawer() {
  return <AttentionContextDrawer threadRef={threadRef} requestId="request-1" cwd={undefined} />;
}

it("shows a neutral Context pill, closed, and reads no message text yet", async () => {
  using _seeded = seed();
  await using screen = await render(drawer());
  const toggle = screen.getByRole("button", { name: "Context" });
  await expect.element(toggle).toBeVisible();
  expect(toggle.element().getAttribute("aria-expanded")).toBe("false");
  expect(screen.container.querySelector('[data-slot="attention-context-body"]')).toBeNull();
  expect(state.textReads.every((id) => id === undefined)).toBe(true);
});

it("uses the secondary surface, not an alarm colour", async () => {
  using _seeded = seed();
  await using screen = await render(drawer());
  const toggle = screen.getByRole("button", { name: "Context" }).element();
  expect(toggle.className).toContain("bg-secondary");
  expect(toggle.className).not.toMatch(/destructive|error|red/);
});

it("opens the assistant message that led to the question, not a later one", async () => {
  using _seeded = seed();
  await using screen = await render(drawer());
  await screen.getByRole("button", { name: "Context" }).click();

  await expect
    .element(screen.getByTestId("markdown"))
    .toHaveTextContent("I can ship this two ways. Which do you prefer?");
  expect(screen.container.textContent).not.toContain("A later message.");
  expect(
    screen.getByRole("button", { name: "Context" }).element().getAttribute("aria-expanded"),
  ).toBe("true");
});

it("scrolls inside a bounded drawer instead of growing the card", async () => {
  using _seeded = seed();
  state.text.set("m2", Array.from({ length: 80 }, (_, line) => `Line ${line}`).join("\n"));
  await using screen = await render(drawer());
  await screen.getByRole("button", { name: "Context" }).click();
  const body = screen.container.querySelector<HTMLElement>('[data-slot="attention-context-body"]')!;
  expect(body.className).toContain("max-h-48");
  expect(body.className).toContain("overflow-y-auto");
});

it("closes again", async () => {
  using _seeded = seed();
  await using screen = await render(drawer());
  await screen.getByRole("button", { name: "Context" }).click();
  await screen.getByRole("button", { name: "Context" }).click();
  expect(screen.container.querySelector('[data-slot="attention-context-body"]')).toBeNull();
});

it("says so when the message text is not available", async () => {
  using _seeded = seed();
  state.text.delete("m2");
  await using screen = await render(drawer());
  await screen.getByRole("button", { name: "Context" }).click();
  await expect.element(screen.getByText("The earlier message is not available.")).toBeVisible();
});

it("is absent when the thread has no assistant message before the question", async () => {
  state.rows = [{ item: { id: "q1", type: "user_input_request", requestId: "request-1" } }];
  using _emptied = emptied();
  await using screen = await render(drawer());
  expect(screen.container.querySelector('[data-slot="attention-context"]')).toBeNull();
});
