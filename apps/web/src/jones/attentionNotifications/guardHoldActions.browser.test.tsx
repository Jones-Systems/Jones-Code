/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import {
  applyGuardHoldOverlay,
  guardHoldBatchView,
} from "@t3tools/client-runtime/jones/attention-notifications";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AttentionInboxItem } from "@t3tools/contracts/jones/attentionInbox";
import {
  DestructiveGuardHoldError,
  type DestructiveGuardHold,
} from "@t3tools/contracts/jones/destructiveGuardHold";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";

const commands = vi.hoisted(() => ({ resolve: vi.fn(), list: vi.fn() }));
const toasts = vi.hoisted(() => ({ add: vi.fn() }));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  createEnvironmentRpcCommand: ((_runtime: unknown, options: { label: string }) => ({
    label: options.label,
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: { label: string }) =>
    command.label === "web:guard-hold-resolve" ? commands.resolve : commands.list) as never,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  readEnvironment: (() => ({
    connection: { phase: "connected" },
    serverConfig: { environment: { capabilities: { supportsDestructiveGuardHolds: true } } },
  })) as never,
}));
vi.mock(import("../../components/ui/toast"), async (importOriginal) => ({
  ...(await importOriginal()),
  toastManager: toasts as never,
}));
vi.mock(import("../../components/ProjectFavicon"), () => ({
  ProjectFavicon: (() => <span data-testid="project-favicon" />) as never,
}));
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadShell: ((ref: { threadId: string } | null) =>
    ref === null
      ? null
      : { projectId: "project-1", title: `Thread ${ref.threadId}`, pullRequests: [] }) as never,
  useProject: ((ref: unknown) =>
    ref === null ? null : { id: "project-1", title: "Jones" }) as never,
}));
vi.mock(import("../../state/workstreamsPersonal"), async (importOriginal) => ({
  ...(await importOriginal()),
  usePersonalWorkstreams: (() => ({
    state: { assignmentsByThreadKey: new Map(), workstreams: [] },
  })) as never,
}));

import { render, type Screen } from "../../../test/render";
import { AttentionNotificationDock } from "./AttentionNotificationDock";
import { deriveInboxEntries } from "./attentionStack";
import {
  getGuardHoldOverlay,
  useGuardHoldHandlers,
  useGuardHoldOverlayState,
} from "./guardHoldActions";

const env = EnvironmentId.make("env-1");
const project = ProjectId.make("project-1");
const MB = 1024 * 1024;
const digest = (seed: string) => seed.repeat(64).slice(0, 64);

function makeHold(revision = 1, extraTitle?: string): DestructiveGuardHold {
  return {
    holdId: "hold-1",
    revision,
    environmentId: env,
    threadId: ThreadId.make("thread-hold"),
    status: "pending",
    createdAt: "2026-12-06T12:00:00.000Z",
    expiresAt: "2026-12-06T13:00:00.000Z",
    origin: { channel: "interactive_ui", originLabel: "MacBook", isVoice: false },
    items: [
      {
        itemId: "caches",
        effectDigest: digest("a"),
        title: extraTitle ?? "Delete build caches",
        shortExplanation: "Rebuilt on the next build.",
        reversibility: "recoverable",
        expectedRemovedBytes: 400 * MB,
      },
      {
        itemId: "worktrees",
        effectDigest: digest("b"),
        title: "Remove stale worktrees",
        shortExplanation: "Merged branches only.",
        reversibility: "irreversible",
        members: [
          { memberId: "w1", effectDigest: digest("c"), label: "feat-a", expectedRemovedBytes: MB },
          { memberId: "w2", effectDigest: digest("d"), label: "feat-b", expectedRemovedBytes: MB },
        ],
      },
      {
        itemId: "logs",
        effectDigest: digest("e"),
        title: "Truncate logs",
        shortExplanation: "Keeps the last week.",
        reversibility: "recoverable",
      },
    ],
  } as unknown as DestructiveGuardHold;
}

function inboxItem(hold: DestructiveGuardHold): AttentionInboxItem {
  return {
    environmentId: env,
    kind: "guard_hold",
    itemId: hold.holdId,
    threadId: hold.threadId,
    threadTitle: "Disk cleanup",
    projectId: project,
    createdAt: hold.createdAt,
    hold,
  };
}

/** The live wiring in small: inbox items through the overlay into the dock and its handlers. */
function Harness({ items }: { items: ReadonlyArray<AttentionInboxItem> }) {
  const destructive = useGuardHoldHandlers();
  const overlay = useGuardHoldOverlayState();
  const entries = deriveInboxEntries(items, {
    threadOf: () => undefined,
    untitled: "Untitled thread",
    acceptsGuardHolds: () => true,
    holdOf: (key, hold) => applyGuardHoldOverlay(overlay, key, hold),
    batchOf: (hold) => guardHoldBatchView(hold),
  });
  return (
    <AttentionNotificationDock
      entries={entries}
      surface="dock"
      onOpenThread={vi.fn()}
      onHide={vi.fn()}
      destructive={destructive}
    />
  );
}

const success = (value: unknown) => ({ _tag: "Success", value }) as const;
const failure = (error: unknown) => ({ _tag: "Failure", cause: Cause.fail(error) }) as const;

/** Each test starts from clean spies and an empty overlay, before it sets up its replies. */
function reset() {
  commands.resolve.mockReset();
  commands.list.mockReset();
  toasts.add.mockReset();
  getGuardHoldOverlay().retain(new Set());
}

function card(screen: Screen) {
  return screen.container.querySelector('[data-slot="destructive-hold-card"]');
}

it("approves part of a hold through guardHold.resolve, then leaves the stack", async () => {
  reset();
  commands.resolve.mockResolvedValue(success(makeHold(2)));
  await using screen = await render(<Harness items={[inboxItem(makeHold())]} />);
  await screen.getByRole("checkbox", { name: "Truncate logs" }).click();
  await screen.getByRole("button", { name: "Show details for Remove stale worktrees" }).click();
  await screen.getByRole("checkbox", { name: "feat-b" }).click();
  await screen.getByRole("textbox", { name: "Note to the agent" }).fill("keep feat-b for now");
  await screen.getByRole("button", { name: "Approve 2 of 3 & Send" }).click();

  await vi.waitFor(() => expect(commands.resolve).toHaveBeenCalledTimes(1));
  expect(commands.resolve).toHaveBeenCalledWith({
    environmentId: env,
    input: {
      holdId: "hold-1",
      revision: 1,
      approvedItemIds: ["caches", "worktrees"],
      approvedMemberIdsByItem: { worktrees: ["w1"] },
      skippedItemIds: ["logs"],
      note: "keep feat-b for now",
    },
  });
  await vi.waitFor(() => expect(card(screen)).toBeNull());
});

it("denies everything with the note", async () => {
  reset();
  commands.resolve.mockResolvedValue(success(makeHold(2)));
  await using screen = await render(<Harness items={[inboxItem(makeHold())]} />);
  await screen.getByRole("textbox", { name: "Note to the agent" }).fill("not today");
  await screen.getByRole("button", { name: "Deny all" }).click();
  await vi.waitFor(() =>
    expect(commands.resolve).toHaveBeenCalledWith({
      environmentId: env,
      input: {
        holdId: "hold-1",
        revision: 1,
        approvedItemIds: [],
        skippedItemIds: ["caches", "worktrees", "logs"],
        note: "not today",
      },
    }),
  );
  await vi.waitFor(() => expect(card(screen)).toBeNull());
});

it("reloads a hold that changed since it was shown, and shows its current items", async () => {
  reset();
  commands.resolve.mockResolvedValue(
    failure(new DestructiveGuardHoldError({ code: "stale_revision" })),
  );
  commands.list.mockResolvedValue(
    success({ environmentId: env, holds: [makeHold(2, "Delete build caches and logs")] }),
  );
  await using screen = await render(<Harness items={[inboxItem(makeHold())]} />);
  await screen.getByRole("button", { name: "Approve 3 of 3" }).click();

  await vi.waitFor(() =>
    expect(commands.list).toHaveBeenCalledWith({
      environmentId: env,
      input: { threadId: "thread-hold" },
    }),
  );
  await expect
    .element(screen.getByRole("checkbox", { name: "Delete build caches and logs" }))
    .toBeVisible();
  expect(toasts.add).toHaveBeenCalledWith(
    expect.objectContaining({ type: "warning", title: "This approval request changed" }),
  );

  // The next answer names the reloaded revision.
  commands.resolve.mockResolvedValue(success(makeHold(3)));
  await screen.getByRole("button", { name: "Approve 3 of 3" }).click();
  await vi.waitFor(() =>
    expect(commands.resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ revision: 2 }) }),
    ),
  );
  await vi.waitFor(() => expect(card(screen)).toBeNull());
});

it("drops a hold that already ended elsewhere instead of leaving a broken card", async () => {
  reset();
  commands.resolve.mockResolvedValue(
    failure(new DestructiveGuardHoldError({ code: "hold_not_pending", status: "resolved" })),
  );
  await using screen = await render(<Harness items={[inboxItem(makeHold())]} />);
  await screen.getByRole("button", { name: "Deny all" }).click();
  await vi.waitFor(() => expect(card(screen)).toBeNull());
  expect(toasts.add).toHaveBeenCalledWith(
    expect.objectContaining({ type: "info", title: "This approval request already ended" }),
  );
});

it("keeps the card for another try when the answer fails for another reason", async () => {
  reset();
  commands.resolve.mockResolvedValue(
    failure(new DestructiveGuardHoldError({ code: "resolver_not_permitted" })),
  );
  await using screen = await render(<Harness items={[inboxItem(makeHold())]} />);
  await screen.getByRole("button", { name: "Deny all" }).click();
  await vi.waitFor(() =>
    expect(toasts.add).toHaveBeenCalledWith(expect.objectContaining({ type: "error" })),
  );
  expect(card(screen)).not.toBeNull();
  await expect.element(screen.getByRole("button", { name: "Deny all" })).toBeEnabled();
});

it("leaves the stack when the server's inbox drops the hold", async () => {
  reset();
  await using screen = await render(<Harness items={[inboxItem(makeHold())]} />);
  expect(card(screen)).not.toBeNull();
  await screen.rerender(<Harness items={[]} />);
  expect(card(screen)).toBeNull();
});
